const defaults = {
  wechat_article: { usage: '公众号图文', tone: '清晰自然', targetWords: '800-1800' },
  xiaohongshu: { usage: '小红书', tone: '自然，短段落', targetWords: '100-500' },
  press_release: { usage: '官网新闻', tone: '正式', targetWords: '500-800' },
  report_brief: { usage: '工作简报', tone: '简洁，交代进展与结果', targetWords: '500-1000' },
  weibo: { usage: '微博', tone: '简明直接', targetWords: '80-140' },
};

// These are writing choices, not platform limits. A manually edited length wins.
export const NOTE_MODES = [
  { value: '', label: '按材料', hint: '写下发生了什么、读者最关心什么，或直接粘贴原稿。' },
  { value: 'recap', label: '现场回顾', targetWords: '400-900',
    hint: '这场活动有哪些值得记住的问题、回答或现场片段？',
    tone: '从活动的核心问题或现场细节切入。用短段落依次写有依据的观点、问答或体验，保留专业名词。没有原话不要加引号。' },
  { value: 'notice', label: '报名预告', targetWords: '300-900',
    hint: '粘贴场次安排、面向人群、截止时间和报名方式。没有确认的可以留空。',
    tone: '给有意参加的读者写。按时间列出材料里已确认的场次、主题、对象与参加方式，区分活动时间和报名截止时间。不得补造名额、链接或二维码。' },
  { value: 'invitation', label: '互动征集', targetWords: '40-180',
    hint: '想向同学们征集什么？写下参与方式或一个想问大家的问题。',
    tone: '用一两句面向同学的问题或邀请开场，写清材料中已有的参与方法。不要添加未经确认的奖励、联系方式或承诺。' },
];

export function assignmentFor(key, mode) {
  const base = defaults[key] || defaults.press_release;
  const option = key === 'xiaohongshu' && NOTE_MODES.find(item => item.value === mode);
  return option?.tone ? { ...base, tone: option.tone, targetWords: option.targetWords, noteMode: option.value }
    : { ...base, noteMode: '' };
}

// The same per-channel values must drive the settings controls, the draft and the outgoing request.
// Older server snapshots only kept the tone of a secondary note, not the mode selector.
export function resolveAssignment(key, saved = {}) {
  const mode = saved.noteMode ?? (key === 'xiaohongshu' && NOTE_MODES.find(item => item.tone === saved.tone)?.value);
  const preset = assignmentFor(key, mode);
  return {
    ...preset, usage: saved.usage || preset.usage, tone: saved.tone || preset.tone,
    targetWords: String(saved.targetWords || preset.targetWords),
    targetWordsEdited: saved.targetWordsEdited ?? Boolean(saved.targetWords && saved.targetWords !== preset.targetWords),
  };
}

export function changeNoteMode(saved, mode) {
  const prior = resolveAssignment('xiaohongshu', saved);
  const preset = assignmentFor('xiaohongshu', mode);
  return prior.targetWordsEdited
    ? { ...preset, targetWords: prior.targetWords, targetWordsEdited: true }
    : { ...preset, targetWordsEdited: false };
}

export function channelSettings(channels, primary, otherChannels) {
  return Object.fromEntries(channels.filter(key => Object.hasOwn(defaults, key)).map((key, index) => {
    const { usage, tone, targetWords } = resolveAssignment(key, index === 0 ? primary : otherChannels?.[key]);
    return [key, { usage, tone, targetWords }];
  }));
}
