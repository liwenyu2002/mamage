// 推文模板 AI 填充：把"结构化模板的占位符清单 + 用户简报"交给文本模型，
// 返回 { title, digest, values } 严格 JSON，前端据此把 {{占位符}} 替换成成稿文案。
// 模型配置与搜索解析同源（AI_TEXT_API_KEY / AI_TEXT_BASE_URL，分销商优先）。
const { detectUnsupportedFacts } = require('./news_fact_check');
const { textModelConfig, requestTextObject } = require('./structured_text_model');

const REQUEST_TIMEOUT_MS = Math.max(5000, Number(process.env.WECHAT_AI_FILL_TIMEOUT_MS || 45000));
const MAX_SLOTS = 24;

function modelText(value) {
  return typeof value === 'string' || Number.isFinite(value) ? String(value) : '';
}

/**
 * @param {Array<{key:string,label:string,hint?:string}>} slots 占位符清单
 * @param {string} brief 用户简报（活动名称/时间/亮点等，自由文本）
 * @param {object} [opts] { titleHint }
 */
async function aiFillArticleTemplate(slots, brief, opts = {}) {
  const cfg = textModelConfig(process.env.WECHAT_AI_FILL_MODEL);
  if (!cfg.apiKey) {
    const err = new Error('AI_TEXT_API_KEY_NOT_CONFIGURED');
    err.status = 503;
    throw err;
  }
  const safeSlots = (Array.isArray(slots) ? slots : [])
    .slice(0, MAX_SLOTS)
    .map((s) => ({ key: String(s.key || '').slice(0, 40), label: String(s.label || s.key || '').slice(0, 60), hint: s.hint ? String(s.hint).slice(0, 120) : undefined }))
    .filter((s) => s.key);
  if (!safeSlots.length) {
    const err = new Error('NO_SLOTS');
    err.status = 400;
    throw err;
  }

  const source = String(brief || '').slice(0, 2000);
  const system = [
    '你是高校公众号的资深推文创作者。用户给出一篇推文模板的占位符清单（带编号）和活动简报，你负责为每个占位符撰写成稿文案。',
    '只输出一个 JSON 对象，不要解释，不要 markdown 代码块。结构固定为：',
    '{"title": "推文标题（20字内，可带主副题分隔）", "digest": "摘要（54字内，概括亮点）", "values": ["第1个占位符的文案", "第2个占位符的文案", ...]}',
    'values 必须是与占位符清单等长、同顺序的字符串数组——不要输出对象、不要输出编号说明。',
    '写作要求：',
    '- 文风：庄重里有温度，符合高校官方公众号调性；杜绝空话套话堆砌，多用具体细节。',
    '- 每个 value 是纯文本，不要 markdown 标记（#、*、>），段落间用 \\n 分隔；长度按占位符语义判断（一句话/一段话/多段）。同名占位符只输出一次。',
    '只使用简报有依据的姓名、人数、发言和结果。原话逐字摘录。缺少依据的事实型占位符返回空字符串，保留其数组位置。标题、摘要使用同一份材料。',
    '- title 里的占位符也要替换进 title 值里（如"{{活动名称}}圆满结束"→"XX晚会圆满结束"风格的具体标题）。',
    `- 今天是 ${new Date().toISOString().slice(0, 10)}，简报里的相对日期要换算成具体日期。`,
  ].join('\n');

  const user = [
    `活动简报：${source || '（未提供活动事实）'}`,
    opts.titleHint ? `标题方向参考：${String(opts.titleHint).slice(0, 200)}` : '',
    '占位符清单（values 数组按此顺序输出）：',
    ...safeSlots.map((s, i) => `${i + 1}. ${s.label}${s.key !== s.label ? `（${s.key}）` : ''}${s.hint ? ` | 补充说明: ${s.hint}` : ''}`),
  ].filter(Boolean).join('\n');

  const parsed = await requestTextObject(cfg, {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    temperature: 0.6,
    max_tokens: 2200,
  }, { timeout: REQUEST_TIMEOUT_MS, timeoutCode: 'AI_FILL_TIMEOUT', signal: opts.signal });

  // 数组按下标对齐（首选）；对象按键名精确/宽松匹配兜底（历史格式/模型自由发挥）
  const normKey = (k) => String(k || '').replace(/[\s：:]/g, '').toLowerCase();
  const keyMap = new Map(safeSlots.map((s) => [normKey(s.key), s.key]));
  const needsReview = new Set();
  const checkedText = (raw, label, verbatim = false) => {
    const text = modelText(raw).trim();
    if (!text) return '';
    const quote = text.replace(/^“(.*)”$|^"(.*)"$|^「(.*)」$/s, (_, a, b, c) => a ?? b ?? c);
    if (detectUnsupportedFacts(text, source).length || (verbatim && (!quote || !source.includes(quote)))) {
      needsReview.add(label);
      return '';
    }
    return modelText(raw);
  };
  const values = new Map();
  const positional = Array.isArray(parsed?.values);
  const entries = positional
    ? safeSlots.map((slot, i) => [slot.key, parsed.values[i]])
    : Object.entries(parsed?.values && typeof parsed.values === 'object' ? parsed.values : {})
      .map(([rawKey, value]) => [keyMap.get(normKey(rawKey)), value]);
  for (const [key, value] of entries) {
    if (!key || (!positional && values.has(key))) continue;
    const text = checkedText(value, key, /原话|直接引语|发言原文/.test(key));
    if (text) { values.set(key, text); needsReview.delete(key); }
  }
  if (!values.size && !needsReview.size) {
    if (!entries.length || !entries.every(([key, value]) => key && typeof value === 'string' && !value.trim())) {
      throw Object.assign(new Error('AI_FILL_INVALID_JSON'), { status: 502 });
    }
    entries.forEach(([key]) => needsReview.add(key));
  }
  const title = checkedText(parsed.title, '标题'), digest = checkedText(parsed.digest, '摘要');
  return {
    title: title.slice(0, 64) || null,
    digest: digest.slice(0, 120) || null,
    values: Object.fromEntries(values), needsReview: [...needsReview],
    model: cfg.model,
  };
}

module.exports = { aiFillArticleTemplate };
