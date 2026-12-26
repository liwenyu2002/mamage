export const videoPublicationPlatforms = { wechat: '视频号', douyin: '抖音', xiaohongshu: '小红书' };

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function collectVideoPublicationEvidence({ offsets, sources, spokenCaptions, previewCaptions }) {
  const sourceNames = new Map(sources.map(source => [source.id, text(source.name)]));
  const spokenByClip = new Map(spokenCaptions.map(caption => [caption.clipId, caption]));
  const evidence = [];
  for (const { clip, start, end } of offsets) {
    if (clip.kind === 'blank' || !(end > start)) continue;
    const source = sourceNames.get(clip.sourceId) || '';
    const title = text(clip.title) || text(clip.name) || source;
    if (title) evidence.push({ kind: 'title', text: title, start, end });
    const caption = spokenByClip.get(clip.id);
    if (caption) evidence.push({
      kind: 'quote', text: caption.text, original: caption.originalText, clipped: caption.clipped,
      start: caption.start, end: caption.end, source,
      sourceStart: Number(clip.transcriptCue.start), sourceEnd: Number(clip.transcriptCue.end),
    });
  }
  for (const caption of previewCaptions) {
    if (typeof caption.cue?.originalText === 'string' || !text(caption.text)) continue;
    evidence.push({ kind: 'caption', text: text(caption.text), start: caption.start, end: caption.end });
  }
  return evidence.sort((a, b) => a.start - b.start);
}

export function initialVideoPublicationDraft(evidence, { separateTitle = false } = {}) {
  const titles = evidence.filter(item => item.kind === 'title');
  const quotes = evidence.filter(item => item.kind === 'quote' && !item.clipped);
  const candidates = quotes.length ? [...titles.slice(0, 1), ...quotes] : titles;
  const unique = new Map();
  for (const item of candidates) {
    if (!unique.has(item.text)) unique.set(item.text, item);
    if (unique.size === 3) break;
  }
  const references = [...unique.values()];
  const headline = separateTitle && references[0]?.kind === 'title' ? references[0] : null;
  const body = (headline ? references.slice(1) : references).map(item => item.text).join('\n\n');
  return { ...(separateTitle ? { title: headline?.text || '' } : {}), body, topics: '', references };
}

export function videoPublicationTopics(raw) {
  return [...new Set(text(raw).split(/[\s#,，、＃]+/u).filter(Boolean))].map(topic => '#' + topic);
}

export function videoPublicationText(draft) {
  return [text(draft.body), videoPublicationTopics(draft.topics).join(' ')].filter(Boolean).join('\n\n');
}
