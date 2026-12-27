// 推文结构化模板库：模板 = 带占位符的 markdown（markdownToDoc 直接可转画布块），
// {{占位符}} 为占位文（AI 填充目标），![图注](占位图地址) 为占位图位（用户从相册/中转站换图）。
// 约定：占位符名即语义（活动名称/时间/地点…），AI 填充时按名生成；模板改动注意保持
// markdown 语法与 markdownToDoc 支持的子集一致（##/### 标题、> 引用、--- 分隔线、![..](..) 图片卡、普通段落）。

import { escapeHtml } from '../utils/escapeHtml';
import { PLACEHOLDER_IMAGE } from './imagePlaceholders';
export { PLACEHOLDER_IMAGE };

// 每个模板附 slots 提示（key 同 markdown 内占位符一致），供 AI 面板展示与后端提示
export const ARTICLE_TEMPLATES = [
  {
    key: 'recap',
    name: '活动回顾（图集型）',
    icon: '📸',
    desc: '导语 + 精彩瞬间图组 + 成果数据 + 致谢落款，适合晚会/比赛/典礼后的回顾推文',
    titleTemplate: '{{活动名称}}，圆满落幕',
    digestTemplate: '{{一句话总结}}',
    markdown: [
      '{{开场导语：交代活动名称、时间地点与整体氛围，两到三句}}',
      '',
      '---',
      '',
      '## 精彩瞬间',
      '',
      `![占位图：现场大场面](${PLACEHOLDER_IMAGE})`,
      '',
      `![占位图：特写镜头](${PLACEHOLDER_IMAGE})`,
      '',
      `![占位图：互动瞬间](${PLACEHOLDER_IMAGE})`,
      '',
      '{{精彩瞬间串述：按图片顺序描述现场高光，一段或两段}}',
      '',
      '## 数说这场活动',
      '',
      '{{成果数据：参与人数、作品数量、覆盖环节等，用具体数字说话}}',
      '',
      '> {{参与者感言：一句真挚的原话或总结}}',
      '',
      '---',
      '',
      '{{结尾致谢：感谢参与者/组织方，预告后续安排或查看完整相册的引导}}',
      '',
      '{{落款单位与日期}}',
    ].join('\n'),
  },
  {
    key: 'preview',
    name: '活动预告',
    icon: '📢',
    desc: '亮点先行 + 时间地点 + 议程安排 + 报名方式，适合活动前一周发布',
    titleTemplate: '{{活动名称}}来了！{{亮点关键词}}',
    digestTemplate: '{{一句话亮点}}',
    markdown: [
      '{{悬念开场：用一个提问或场景把读者带入，点出活动主题}}',
      '',
      '---',
      '',
      '## 活动亮点',
      '',
      '{{亮点一：与常规活动不同的看点}}',
      '',
      '{{亮点二：嘉宾/环节/福利}}',
      '',
      `![占位图：活动主视觉或往届照片](${PLACEHOLDER_IMAGE})`,
      '',
      '## 时间与地点',
      '',
      '{{时间}}',
      '',
      '{{地点}}',
      '',
      '## 活动议程',
      '',
      '### {{议程环节一}}',
      '',
      '{{环节一内容简介}}',
      '',
      '### {{议程环节二}}',
      '',
      '{{环节二内容简介}}',
      '',
      '### {{议程环节三}}',
      '',
      '{{环节三内容简介}}',
      '',
      '---',
      '',
      '> {{报名方式：链接、二维码位置说明或联系人}}',
      '',
      '{{结尾号召：欢迎语与期待}}',
    ].join('\n'),
  },
  {
    key: 'interview',
    name: '人物专访',
    icon: '🎙️',
    desc: '金句开场 + 三段式问答 + 寄语收尾，适合师生/获奖者/志愿者专访',
    titleTemplate: '{{人物身份}}{{人物姓名}}：{{主题关键词}}',
    digestTemplate: '{{一句话人物印象}}',
    markdown: [
      '> {{金句：受访者最打动人的一句话}}',
      '',
      '{{人物引入：身份、场景、为什么采访 TA}}',
      '',
      `![占位图：受访者工作照](${PLACEHOLDER_IMAGE})`,
      '',
      '## {{小标题一：初见/起点}}',
      '',
      '{{第一段问答正文：围绕起点与经历展开}}',
      '',
      '## {{小标题二：过程/挑战}}',
      '',
      '{{第二段问答正文：遇到的困难与坚持}}',
      '',
      `![占位图：受访者特写或成果照](${PLACEHOLDER_IMAGE})`,
      '',
      '## {{小标题三：收获/寄语}}',
      '',
      '{{第三段问答正文：收获与对读者的寄语}}',
      '',
      '---',
      '',
      '{{结尾：快问快答或一句话总结}}',
    ].join('\n'),
  },
  {
    key: 'recruit',
    name: '纳新宣传',
    icon: '✨',
    desc: '我们是谁 + 你将收获 + 岗位要求 + 加入方式，适合社团/组织纳新',
    titleTemplate: '{{组织名称}}纳新 | {{吸引点}}',
    digestTemplate: '{{一句话纳新号召}}',
    markdown: [
      '{{开场：面向新同学的呼唤，点出组织名称与气质}}',
      '',
      `![占位图：组织合照或作品墙](${PLACEHOLDER_IMAGE})`,
      '',
      '## 我们是谁',
      '',
      '{{组织介绍：定位、代表作、团队氛围}}',
      '',
      '## 你将收获',
      '',
      '{{收获清单：技能、作品、伙伴、平台机会}}',
      '',
      '## 我们期待这样的你',
      '',
      '{{要求说明：门槛与热情的平衡，鼓励尝试}}',
      '',
      '---',
      '',
      '## 加入我们',
      '',
      '{{报名方式：渠道、截止时间、面试安排}}',
      '',
      '> {{一句话收尾号召}}',
    ].join('\n'),
  },
  {
    key: 'award',
    name: '获奖喜报',
    icon: '🏆',
    desc: '喜讯宣布 + 获奖名单 + 备赛故事 + 致谢，适合竞赛/评比结果公布',
    titleTemplate: '喜报 | {{奖项名称}}，{{获奖主体}}！',
    digestTemplate: '{{一句话喜讯}}',
    markdown: [
      '{{喜讯宣布：直接报喜，交代奖项全称、颁发方与等级}}',
      '',
      `![占位图：获奖证书或领奖现场](${PLACEHOLDER_IMAGE})`,
      '',
      '## 获奖名单',
      '',
      '{{获奖名单：按奖项等级或成员分工列出}}',
      '',
      '## 喜报背后',
      '',
      '{{备赛故事：时间线、困难与突破，体现努力}}',
      '',
      `![占位图：备赛日常照片](${PLACEHOLDER_IMAGE})`,
      '',
      '---',
      '',
      '{{致谢与展望：感谢指导老师与各方支持，下一站目标}}',
    ].join('\n'),
  },
  {
    key: 'greeting',
    name: '节点祝福/致谢',
    icon: '🌸',
    desc: '节气/节日问候或公开致谢，轻量图文，适合教师节、毕业季、周年等节点',
    titleTemplate: '{{节日名称}} | {{祝福主题}}',
    digestTemplate: '{{一句话祝福}}',
    markdown: [
      '{{开场：节点引入与氛围铺垫，两三句}}',
      '',
      `![占位图：应景照片](${PLACEHOLDER_IMAGE})`,
      '',
      '{{主体：回忆、感谢或祝福的具体表达，可分两段}}',
      '',
      '> {{一句话祝福或致谢}}',
      '',
      '---',
      '',
      '{{结尾：落款与互动引导（留言/投稿）}}',
    ].join('\n'),
  },
];

const placeholder = /\{\{([^{}]{2,40})\}\}/g;

export function extractPlaceholders(text) {
  const keys = Array.from(String(text || '').matchAll(placeholder), match => match[1].trim());
  return [...new Set(keys.filter(Boolean))];
}

const blockPlaceholders = new WeakMap();

function scanPlaceholders(text) {
  // 原来的全文匹配允许跨块换行。下一块前还有一个换行，40 字上限最多留下 39 字。
  const pending = text.slice(-41).match(/\{\{[^{}]{0,39}$/)?.[0] || '';
  return { keys: extractPlaceholders(text), pending };
}

export function draftPlaceholders({ doc, title, digest }) {
  const header = scanPlaceholders([title, digest].join('\n'));
  const keys = new Set(header.keys);
  let prefix = header.pending;
  doc.forEach(block => {
    const html = String(block.html ?? ''), content = String(block.content ?? ''), caption = String(block.caption ?? '');
    let cached = blockPlaceholders.get(block);
    // 同一块可能被原地编辑，上一块也可能留下未闭合的占位符。
    if (!cached || cached.html !== html || cached.content !== content || cached.caption !== caption || cached.prefix !== prefix) {
      const text = [html, content, caption].join('\n');
      cached = { html, content, caption, prefix, ...scanPlaceholders(prefix ? prefix + '\n' + text : text) };
      if (typeof block === 'object') blockPlaceholders.set(block, cached);
    }
    for (const key of cached.keys) keys.add(key);
    prefix = cached.pending;
  });
  return [...keys];
}

export function fillTemplateDraft(draft, started, response, limits) {
  const filled = new Set();
  const replace = (text, html = false) => typeof text === 'string' ? text.replace(placeholder, (token, raw) => {
    const key = raw.trim(), value = response.values?.[key];
    if (typeof value !== 'string' || !value.trim()) return token;
    filled.add(key);
    return html ? escapeHtml(value).replace(/\n/g, '<br>') : value;
  }) : text;
  const header = field => {
    const current = draft[field];
    if (current !== started[field]) return current;
    const next = current ? replace(current) : response[field] || current;
    return next === current ? current : Array.from(next).slice(0, limits[field]).join('');
  };
  const doc = draft.doc.map(block => {
    const html = replace(block.html, true), content = replace(block.content), caption = replace(block.caption);
    return html === block.html && content === block.content && caption === block.caption
      ? block : { ...block, html, content, caption };
  });
  return { doc, title: header('title'), digest: header('digest'), filled: filled.size };
}
