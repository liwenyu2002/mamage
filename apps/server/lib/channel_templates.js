const { readJsonColumn } = require('./json_column');

const MAX_CHANNEL_PHOTOS = 30;

const CHANNEL_POLICIES = {
  press_release: { name: '新闻稿', usage: '官网正式报道', tone: '第三人称、客观正式', targetWords: '500-800', defaultTokens: 1600,
    rules: ['按标题、导语、正文组织；围绕新闻点展开。', '按正文需要选配图片。'] },
  report_brief: { name: '工作简报', usage: '向上级报送', tone: '简洁规范、突出行动和结果', targetWords: '500-1000', defaultTokens: 1400,
    rules: ['按实际材料说明事项、做法和已有成效。政策依据、量化数据及下一步计划只有材料明确提供时才写。', '材料有明确落款时保留。'] },
  wechat_article: { name: '公众号推文', usage: '微信公众号图文', tone: '清晰有节奏的新媒体报道', targetWords: '800-1800', defaultTokens: 2400,
    rules: ['用具体事实开篇，按内容分段，可用简短小标题。', '段落与配图按活动环节组织，结尾自然收束。'] },
  xiaohongshu: { name: '小红书笔记', usage: '小红书图文笔记', tone: '自然、适合图文阅读，可以用少量表情', targetWords: '随素材与写法，可短可长', defaultTokens: 1200,
    rules: ['按用户选择的写法组织，可以写活动记录、预告、互动或视频说明。只有作者明确提供亲历材料时才用第一人称，不虚构体验或感受。', '有依据的话题放在 extra.hashtags，话题数量随内容。'] },
  weibo: { name: '微博', usage: '机构微博短讯', tone: '简洁直接', targetWords: '短讯可参考约140字，有需要可展开', defaultTokens: 600,
    rules: ['先写最值得发布的一条事实，可写成一段短讯。', '有依据的话题放在 extra.hashtags。'] },
};

function getChannelPolicy(key) {
  return Object.hasOwn(CHANNEL_POLICIES, key) ? CHANNEL_POLICIES[key] : null;
}

function getChannelPhotoLimit(template) {
  const configured = template?.prompt_fragments?.maxPhotos;
  if (!['number', 'string'].includes(typeof configured) || String(configured).trim() === '') return MAX_CHANNEL_PHOTOS;
  const limit = Number(configured);
  return Number.isSafeInteger(limit) && limit >= 0 ? Math.min(limit, MAX_CHANNEL_PHOTOS) : MAX_CHANNEL_PHOTOS;
}

const BUILTIN_TEMPLATES = Object.entries(CHANNEL_POLICIES).map(([channel_key, policy]) => ({
  channel_key, name: policy.name, version: 1,
  output_schema: { title: 'string', subtitle: 'string', markdown: 'string', photos: 'array', extra: 'object?' },
  prompt_fragments: { systemRules: policy.rules },
  render_target: 'markdown', default_max_tokens: policy.defaultTokens, is_active: 1,
}));

async function getActiveTemplates() {
  const { pool } = require('../db');
  const [rows] = await pool.query(
    `SELECT id, channel_key, name, version, output_schema, prompt_fragments,
            render_target, default_max_tokens, is_active
       FROM channel_templates
      ORDER BY channel_key ASC, version DESC`
  );
  if (!rows.length && process.env.NODE_ENV !== 'production') return BUILTIN_TEMPLATES;

  // A disabled latest revision takes the channel offline, including its older revisions.
  const latestByKey = new Map();
  for (const row of rows) {
    const existing = latestByKey.get(row.channel_key);
    if (!existing || Number(row.version) > Number(existing.version)) latestByKey.set(row.channel_key, row);
  }
  return [...latestByKey.values()].filter(row => Number(row.is_active) === 1).map(row => ({
    ...row,
    output_schema: readJsonColumn(row.output_schema, {}),
    prompt_fragments: readJsonColumn(row.prompt_fragments, {}),
  }));
}

async function getTemplateByKey(key) {
  return (await getActiveTemplates()).find(template => template.channel_key === key) || null;
}

module.exports = { BUILTIN_TEMPLATES, MAX_CHANNEL_PHOTOS, getChannelPolicy, getChannelPhotoLimit, getActiveTemplates, getTemplateByKey };
