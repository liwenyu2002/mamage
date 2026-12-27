import { videoPublicationPlatforms, videoPublicationText } from './videoPublication.mjs';
import { formatVideoSemanticTime as clock } from './videoTime.js';

export const evidenceLabels = { title: '片段标题', quote: '已选原话', caption: '预览字幕' };

// Missing timecodes in older records must not turn into a seek to the first frame.
function timecode(seconds) {
  return Number.isFinite(seconds) && seconds >= 0 ? clock(seconds, true) : null;
}

export function range(start, end) {
  const from = timecode(start);
  const to = timecode(end);
  if ((!from && !to) || (from && to && end <= start)) return '时间待核对';
  return `${from ?? '待核对'}–${to ?? '待核对'}`;
}

// A cover title is a point reference, unlike a clip title which spans a range.
// Keep it in the revisioned reference list so review, sync and render snapshots
// see the same title, source frame and cut without a second storage channel.
const coverPrefix = '封面选帧 · ';
export function isCover(item) {
  return item?.kind === 'title' && Number.isFinite(item.start) && item.start === item.end
    && typeof item.sourceVersion === 'string' && item.sourceVersion.startsWith(coverPrefix);
}

export function coverFor(draft) {
  return Array.isArray(draft?.references) ? draft.references.find(isCover) : undefined;
}

export function coverMatches(cover, cut) {
  return Boolean(cut?.fingerprint && cover?.sourceVersion === coverPrefix + cut.fingerprint);
}

function coverWarning(cover, cut) {
  if (!cut?.fingerprint || !cover.sourceVersion.slice(coverPrefix.length).trim()) return '选帧版本待核对，请对照成片确认。';
  return coverMatches(cover, cut) ? '' : '旧版选帧，请按成片重新定位。';
}

export function coverReference(shot, time, sourceTime, text, cut) {
  return {
    kind: 'title', text, sourceTitle: shot.title, source: shot.source, sourceVersion: coverPrefix + (cut?.fingerprint ?? ''),
    start: time, end: time, sourceStart: sourceTime, sourceEnd: sourceTime,
  };
}

export function coverDescription(item) {
  return [
    `成片 ${timecode(item.start) ?? '时间待核对'}`, item.sourceTitle,
    `原片${item.source ? '《' + item.source + '》' : ''} ${timecode(item.sourceStart) ?? '时间待核对'}`,
    item.text.trim() && '封面字「' + item.text.trim() + '」',
  ].filter(Boolean).join(' · ');
}

export function activityAlbumLabel(album) {
  return [album.title, album.sectionName || (album.sectionId ? `环节 ${album.sectionId}` : '整册')].join(' · ');
}

export function describeReference(item, includeUrl = true) {
  if (isCover(item)) return '封面 · ' + coverDescription(item);
  if (item.activity) return ['活动报道', item.sourceTitle, includeUrl && item.sourceUrl,
    ...(item.activity.albums || []).map(activityAlbumLabel)].filter(Boolean).join(' · ');
  if (item.kind === 'manuscript') return ['稿件', item.sourceTitle, item.sourceVersion, includeUrl && item.sourceUrl].filter(Boolean).join(' · ');
  const label = item.kind === 'quote' && !item.original?.trim() ? '口播记录（缺原转录）' : evidenceLabels[item.kind];
  const timeline = `成片 ${range(item.start, item.end)} · ${label}`;
  if (item.kind !== 'quote') return timeline;
  const sourceRange = range(item.sourceStart, item.sourceEnd);
  return `${timeline} · 原片${item.source ? '《' + item.source + '》' : ''} ${sourceRange}${item.clipped ? '（含裁掉的部分）' : ''}`;
}

export function referenceText(item, includeUrl = true) {
  if (isCover(item)) return describeReference(item);
  const original = item.original?.trim();
  const text = item.text?.trim();
  const label = item.kind === 'quote' ? (original ? '原转录 · ' : '取用文本 · ') : '';
  return [
    describeReference(item, includeUrl), (original || text) && label + (original || item.text),
    original && text && original !== text && '校对稿 · ' + item.text,
    item.clipped && '原话有裁切，请回听成片确认保留的内容。',
  ].filter(Boolean).join('\n');
}

export function subtitleReviewWarning(references, revisions) {
  if (!revisions?.size) return '';
  const quotes = references.some(item => item.kind === 'quote' && revisions.has(item));
  const captions = references.some(item => item.kind === 'caption' && revisions.has(item));
  if (quotes) return captions ? '字幕已改，请核对引语和手动字幕' : '字幕已改，请核对引语';
  return captions ? '手动字幕已改，请核对正文' : '';
}

// Only the live editor supplies revisions keyed by the saved reference objects.
export function publicationHandoff(platform, draft, versionLabel, cut, revisions) {
  const cover = coverFor(draft);
  const references = (draft.references || []).filter(item => !isCover(item));
  const note = platform === 'xiaohongshu';
  const warning = subtitleReviewWarning(references, revisions);
  const reviewed = !warning && cut?.fingerprint && draft.reviewedCut?.fingerprint === cut.fingerprint;
  const records = references.map(item => {
    const saved = referenceText(item, false);
    const revision = revisions?.get(item);
    return revision ? saved + '\n本次校订 · ' + revision : saved;
  });
  const output = videoPublicationText(draft);
  const review = [
    '【核稿用 · 取用时的出处与时间】',
    '修改文案或重新剪辑后，请逐条核对引用内容和时间。',
    references.some(item => item.kind === 'caption' || item.kind === 'quote') && '请在导出成片中核对字幕内容、显示时间和音画同步。',
  ].filter(Boolean).join('\n');
  return [
    [videoPublicationPlatforms[platform], versionLabel, reviewed ? '已核对本版文案' : '文案待复核', warning].filter(Boolean).join(' · '),
    draft.title?.trim() && [note ? '【笔记标题】' : '【标题】', draft.title.trim()].join('\n'),
    output && [note ? '【笔记正文与话题】' : platform === 'douyin' ? '【视频描述与话题】' : '【动态正文与话题】', output].join('\n'),
    cover && ['【封面选帧】', coverWarning(cover, cut), coverDescription(cover)].filter(Boolean).join('\n'),
    records.length && [review, ...records].join('\n\n'),
  ].filter(Boolean).join('\n\n');
}
