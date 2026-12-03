const { OpenAI } = require('openai');

const { clamp } = require('../../lib/editor_shared/videoTimeline.mjs');
const { cleanText, quotedPhrases } = require('../../lib/editor_shared/videoEvidence.mjs');
const { prepareRoughCutSources } = require('../../lib/editor_shared/roughCutSources.mjs');
const MAX_CLIPS = 80;
const MAX_PROJECTS = 20;

function normalizeProjects(input) {
  return (Array.isArray(input) ? input : []).slice(0, MAX_PROJECTS).map((project, index) => ({
    id: cleanText(project && project.id, 120) || `project-${index + 1}`,
    name: cleanText(project && project.name, 200) || `项目 ${index + 1}`,
    description: cleanText(project && project.description, 500),
    eventDate: cleanText(project && project.eventDate, 80),
    tags: (Array.isArray(project && project.tags) ? project.tags : []).map((tag) => cleanText(tag, 40)).filter(Boolean).slice(0, 12),
  }));
}

function heuristicRoughCut({ sources, projects = [], brief, targetDuration, style, aspectRatio }) {
  const target = clamp(targetDuration || 45, 5, 600);
  const clipLength = style === 'dynamic' ? 3.2 : style === 'documentary' ? 7 : style === 'social' ? 4.2 : 5;
  const clips = [];
  const phrases = quotedPhrases(brief);
  const quotes = new Map();
  for (const source of sources) {
    const cue = source.analysis?.transcript?.segments?.find(item =>
      item.end - item.start >= 0.35 && item.end - item.start <= target && phrases.some(phrase => item.text.includes(phrase)));
    if (cue) quotes.set(source, cue);
  }
  const ordered = [...sources.filter(source => quotes.has(source)), ...sources.filter(source => !quotes.has(source))];
  let total = 0;
  let round = 0;
  let previousQuote = false;

  while (total < target - 0.1 && clips.length < MAX_CLIPS && round < 20) {
    let added = false;
    for (let index = 0; index < ordered.length && total < target - 0.1; index += 1) {
      const source = ordered[index];
      const matched = round === 0 && quotes.get(source);
      const quote = matched && matched.end - matched.start <= target - total ? matched : null;
      const usable = Math.min(clipLength, target - total, source.duration);
      if (usable < 0.15) continue;
      const maxStart = Math.max(0, source.duration - usable);
      const ratio = ((round * 0.37) + (index * 0.19)) % 0.92;
      const semanticSegments = source.analysis && Array.isArray(source.analysis.segments) ? source.analysis.segments : [];
      const semanticCandidates = semanticSegments.filter((segment) => segment.keyMoment || (segment.actions && segment.actions.length) || segment.summary);
      const semantic = semanticCandidates.length ? semanticCandidates[(round + index) % semanticCandidates.length] : null;
      const scene = source.analysis && source.analysis.scenes && source.analysis.scenes[(round + index) % source.analysis.scenes.length];
      const start = quote ? quote.start : semantic
        ? Math.min(maxStart, Math.max(0, semantic.start))
        : scene ? Math.min(maxStart, Math.max(0, scene.start)) : Math.min(maxStart, maxStart * ratio);
      const end = quote ? quote.end : Math.min(source.duration, start + usable);
      clips.push({
        sourceId: source.id,
        start: Number(start.toFixed(2)),
        end: Number(end.toFixed(2)),
        speed: 1,
        transition: !clips.length ? 'none' : quote || previousQuote ? 'cut' : style === 'dynamic' ? 'flash' : 'dissolve',
        reason: (quote && '转写原文：' + quote.text) || (semantic && semantic.summary) || source.description || `${source.projectName ? `${source.projectName} · ` : ''}${source.name} 的代表性片段`,
      });
      previousQuote = Boolean(quote);
      total += end - start;
      added = true;
    }
    if (!added) break;
    round += 1;
  }

  return {
    title: cleanText(brief, 60) || 'AI 粗剪方案',
    summary: `${projects.length ? `综合 ${projects.map((project) => project.name).join('、')}，` : ''}按${style === 'dynamic' ? '快节奏' : style === 'documentary' ? '纪实叙事' : style === 'social' ? '社交媒体' : '均衡'}节奏跨项目轮选素材，生成约 ${Math.round(total)} 秒初剪。`,
    targetDuration: target,
    aspectRatio: aspectRatio || '16:9',
    clips,
    captions: [],
    musicMood: style === 'dynamic' ? '节奏明快' : style === 'documentary' ? '克制、温暖' : '轻快自然',
    notes: ['当前使用本地规则粗剪；配置 AI_TEXT_API_KEY 后将由大模型按语义重新编排。'],
  };
}

function extractJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { /* continue */ }
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1]); } catch (e) { /* continue */ }
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch (e) { /* ignore */ }
  }
  return null;
}

function normalizePlan(rawPlan, sources, fallbackInput) {
  const sourceMap = new Map(sources.map((source) => [String(source.id), source]));
  const clips = [];
  (Array.isArray(rawPlan && rawPlan.clips) ? rawPlan.clips : []).slice(0, MAX_CLIPS).forEach((clip) => {
    const source = sourceMap.get(String(clip && clip.sourceId));
    if (!source) return;
    if (clip.start == null || clip.end == null) return;
    const start = Number(clip.start), end = Number(clip.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > source.duration || end - start < 0.15) return;
    clips.push({
      sourceId: source.id,
      start: Number(start.toFixed(2)),
      end: Number(end.toFixed(2)),
      speed: clamp(clip.speed || 1, 0.25, 4),
      transition: ['none', 'cut', 'dissolve', 'fade', 'flash'].includes(clip.transition) ? clip.transition : 'cut',
      reason: cleanText(clip.reason, 240),
    });
  });
  if (!clips.length) return null;

  return {
    title: cleanText(rawPlan.title, 100) || cleanText(fallbackInput.brief, 60) || 'AI 粗剪方案',
    summary: cleanText(rawPlan.summary, 500),
    targetDuration: clamp(rawPlan.targetDuration || fallbackInput.targetDuration || 45, 5, 600),
    aspectRatio: ['16:9', '9:16', '1:1', '4:3'].includes(rawPlan.aspectRatio) ? rawPlan.aspectRatio : (fallbackInput.aspectRatio || '16:9'),
    clips,
    captions: (Array.isArray(rawPlan.captions) ? rawPlan.captions : []).slice(0, 30).map((caption) => ({
      at: clamp(caption && caption.at, 0, 600),
      text: cleanText(caption && caption.text, 120),
    })).filter((caption) => caption.text),
    musicMood: cleanText(rawPlan.musicMood, 120),
    notes: (Array.isArray(rawPlan.notes) ? rawPlan.notes : []).map((note) => cleanText(note, 180)).filter(Boolean).slice(0, 8),
  };
}

async function generateRoughCut(input = {}, { signal } = {}) {
  const { sources } = prepareRoughCutSources(input.sources, input.brief);
  if (!sources.length) {
    const error = new Error('至少需要一个包含时长的视频素材');
    error.status = 400;
    throw error;
  }
  const request = {
    projects: normalizeProjects(input.projects),
    sources,
    brief: cleanText(input.brief, 2000),
    targetDuration: clamp(input.targetDuration || 45, 5, 600),
    style: ['balanced', 'dynamic', 'documentary', 'social'].includes(input.style) ? input.style : 'balanced',
    aspectRatio: ['16:9', '9:16', '1:1', '4:3'].includes(input.aspectRatio) ? input.aspectRatio : '16:9',
  };

  const apiKey = process.env.AI_TEXT_API_KEY || process.env.OPENAI_API_KEY || '';
  if (!apiKey) {
    return { provider: 'heuristic', model: null, plan: heuristicRoughCut(request) };
  }

  const model = process.env.AI_VIDEO_MODEL || process.env.AI_TEXT_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const baseURL = process.env.AI_TEXT_BASE_URL || process.env.DASHSCOPE_BASE_URL || undefined;
  const client = new OpenAI({ apiKey, baseURL, timeout: 90000, maxRetries: 0 });
  const system = [
    '你是专业视频粗剪导演。根据素材元数据与用户目标生成结构化剪辑方案。',
    '只返回 JSON 对象，不要 Markdown。不得虚构 sourceId，不得给出超出素材时长的入点/出点。',
    '优先建立开场、发展、高潮、收束的叙事；避免连续重复同一素材，除非只有一个素材。',
    '若提供多个 projects，结合项目名称、日期、标签和描述建立跨项目叙事，并尽量平衡各项目的代表性镜头。',
    '素材可能包含 projectName、timelineSectionName、photographerName、aiScore、aiQuality，以及 analysis.global / analysis.segments 的全程时间线语义；应优先依照这些真实时间段内容选取片段，不要只按视频开头或单张封面判断。',
    'analysis.transcript.segments 是节选的带时间码转写。采访选段优先匹配剪辑目标中的原话，保留句子起止。只能引用提供的转写文字，不可从画面概述编造台词。',
    'transcript.coverage 只表示实际覆盖范围；缺少转写的时段按现有画面信息选择。captions 是剪辑文案，不可将新写文案冒充人物原话。',
    'clips 每项字段：sourceId,start,end,speed,transition,reason。transition 只能是 none/cut/dissolve/fade/flash。',
    '根字段：title,summary,targetDuration,aspectRatio,clips,captions,musicMood,notes。',
    'captions 每项字段：at,text。总片段数不超过 80。',
  ].join('\n');
  const response = await client.chat.completions.create({
    model,
    temperature: 0.25,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: JSON.stringify(request) },
    ],
  }, { signal });
  const content = response && response.choices && response.choices[0] && response.choices[0].message
    ? response.choices[0].message.content
    : '';
  const parsed = extractJson(content);
  const plan = normalizePlan(parsed, sources, request);
  if (plan) return { provider: 'model', model, plan };
  const fallback = heuristicRoughCut(request);
  fallback.notes = ['模型未返回可用片段，本次已使用本地规则编排。'];
  return { provider: 'heuristic', model: null, plan: fallback };
}

module.exports = { generateRoughCut, heuristicRoughCut, normalizePlan };
