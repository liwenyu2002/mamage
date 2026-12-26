import { eventDateKey as formatNewsDate } from './projectCalendar';
export function newsDraftKey(userId, workspaceId, channelKey) {
  return userId ? `mamage.aiNewsWriter.draft.v2:${userId}:${workspaceId || 'legacy'}${channelKey ? `:${channelKey}` : ''}` : null;
}

export function splitNewsDraft(draft, channelKey) {
  const { batchId, batchStatus, generationStartedAt, channelJobs, generationBase, processedJobIds,
    pendingResults, channelContent, activeChannelKey, selectedChannels, ...material } = draft;
  const batchChannels = Object.keys(generationBase || {});
  const jobChannels = Object.keys(channelJobs || {});
  const batchOwner = batchChannels[0] || jobChannels[0] || activeChannelKey || selectedChannels?.[0];
  const ownsBatch = batchId && batchOwner === channelKey;
  return {
    ...material, activeChannelKey: channelKey,
    selectedChannels: ownsBatch ? [...new Set([channelKey, ...batchChannels, ...jobChannels])] : [channelKey],
    channelContent: ownsBatch ? channelContent : channelContent?.[channelKey] ? { [channelKey]: channelContent[channelKey] } : {},
    pendingResults: ownsBatch ? pendingResults : pendingResults?.[channelKey] ? { [channelKey]: pendingResults[channelKey] } : {},
    ...(ownsBatch ? { batchId, batchStatus, generationStartedAt, channelJobs, generationBase, processedJobIds } : {}),
  };
}

export function newsGenerationBase(content) {
  return { title: String(content?.title || ''), markdown: String(content?.markdownText || '') };
}

export function newsGenerationConflicts(content, base, jobId) {
  const current = newsGenerationBase(content);
  return base ? current.title !== base.title || current.markdown !== base.markdown
    : Boolean((current.title || current.markdown) && content.sourceJobId !== jobId);
}

export function hasNewsDraft(draft) {
  if (!draft) return false;
  return Boolean(draft.batchId || draft.selectedPhotos?.length || draft.participantChips?.length
    || hasNewsSource(draft.formValues || {}, draft.interviewText) || newsMaterialFromForm(draft.formValues || {})
    || [draft.referenceArticle, draft.advancedPrompt].some(value => typeof value === 'string' && value.trim())
    || Object.values(draft.channelContent || {}).some(content =>
      [content?.title, content?.markdownText].some(value => typeof value === 'string' && value.trim())));
}

export function importLegacyNewsDraft(draft) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('旧版草稿格式不正确');
  // Legacy chips came directly from recognition, not human confirmation.
  const channelContent = Object.fromEntries(Object.entries(draft.channelContent || {}).map(([key, value]) =>
    [key, { ...value, generatedHtml: '', factCheck: null }]));
  return { formValues: draft.formValues, selectedPhotos: draft.selectedPhotos,
    selectedChannels: draft.selectedChannels, channelContent,
    activeChannelKey: draft.activeChannelKey, referenceArticle: draft.referenceArticle,
    interviewText: draft.interviewText, participantChips: [], advancedPrompt: '' };
}

export { formatNewsDate };

export function newsMaterialFromForm(form = {}) {
  return [['活动', form.eventName], ['日期', formatNewsDate(form.eventDate)], ['地点', form.location],
    ['主办', form.organizer], ['参与', form.participants], ['活动情况', form.highlights]]
    .filter(([, value]) => typeof value === 'string' && value.trim())
    .map(([label, value]) => `${label}：${value.trim()}`).join('\n');
}

export function restoreNewsForm(form = {}) {
  const rawDate = form.eventDate;
  const date = rawDate ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? `${rawDate}T12:00:00` : rawDate) : null;
  const eventDate = date && !Number.isNaN(date.getTime()) ? date : null;
  if (typeof form.sourceMaterial === 'string') return { ...form, eventDate };
  // Move old facts into the visible material so hidden fields cannot override later edits.
  return { ...form, sourceMaterial: newsMaterialFromForm({ ...form, eventDate }),
    eventName: '', eventDate: null, location: '', organizer: '', participants: '', highlights: '' };
}

export function hasNewsSource(form = {}, interviewText = '') {
  return Boolean(String(form.sourceMaterial || '').trim() || String(form.highlights || '').trim()
    || String(interviewText || '').trim());
}

export function withoutAlbumDefaults(form, defaults = {}) {
  const inferredName = defaults.eventName && form.eventName === defaults.eventName;
  const inferredDate = defaults.eventDate && formatNewsDate(form.eventDate) === formatNewsDate(defaults.eventDate);
  return { ...form, ...(inferredName ? { eventName: '' } : {}), ...(inferredDate ? { eventDate: null } : {}) };
}

export function newsMaterialReviewInput(form, photos, interviewText) {
  return {
    form: Object.fromEntries(['sourceMaterial', 'eventName', 'eventDate', 'location', 'organizer', 'participants', 'highlights']
      .flatMap(key => {
        const value = key === 'eventDate' ? formatNewsDate(form[key]) : form[key];
        return typeof value === 'string' && value.trim() ? [[key, value.trim()]] : [];
      })),
    interviewText: String(interviewText || '').trim(),
    selectedPhotos: photos.map(({ id }) => ({ id })),
  };
}

export const NEWS_EDIT_LIMIT = 10;
// The server checks access to each archive on every review. Keep ordinary
// warnings with the draft, but never save excerpts or restore them via undo.
function withoutReport(content) {
  if (!content?.factCheck?.activity) return content;
  const { activity, ...check } = content.factCheck;
  check.issues = (check.issues || []).filter(issue => !issue.assetId);
  return { ...content, factCheck: check };
}

export function withoutActivityReviews(draft) {
  let { channelContent, pendingResults } = draft;
  for (const [key, content] of Object.entries(channelContent)) {
    const clean = withoutReport(content);
    if (clean !== content) channelContent = { ...channelContent, [key]: clean };
  }
  for (const [key, pending] of Object.entries(pendingResults)) {
    const result = withoutReport(pending.result);
    if (result !== pending.result) pendingResults = { ...pendingResults, [key]: { ...pending, result } };
  }
  return channelContent === draft.channelContent && pendingResults === draft.pendingResults
    ? draft : { ...draft, channelContent, pendingResults };
}

function newsVersion(content, now) {
  const { history, redoHistory, editGroup, editAt, ...version } = withoutReport(content);
  return { ...version, savedAt: now };
}
export function archiveNewsContent(content, now = Date.now()) {
  if (!content?.markdownText && !content?.title) return (content?.history || []).slice(0, NEWS_EDIT_LIMIT);
  return [newsVersion(content, now), ...(content.history || [])].slice(0, NEWS_EDIT_LIMIT);
}

export function recordNewsEdit(base, next, { group = null, now = Date.now(), record = true } = {}) {
  if (base === next) return base;
  if (base.title === next.title && base.markdownText === next.markdownText) return { ...next,
    history: base.history || [], redoHistory: base.redoHistory || [], editGroup: base.editGroup, editAt: base.editAt };
  if (!record) return { ...next, history: base.history || [], redoHistory: base.redoHistory || [], editGroup: null, editAt: 0 };
  const joined = group && group === base.editGroup && now - base.editAt >= 0 && now - base.editAt < 750;
  return { ...next, history: joined ? (base.history || []).slice(0, NEWS_EDIT_LIMIT) : archiveNewsContent(base, now),
    redoHistory: [], editGroup: group, editAt: now };
}

export function stepNewsEdit(content, direction, now = Date.now()) {
  const undo = direction === 'undo', source = undo ? content.history : content.redoHistory;
  if (!source?.length) return content;
  const version = newsVersion(source[0], now);
  return { ...version, history: undo ? source.slice(1, NEWS_EDIT_LIMIT) : [newsVersion(content, now), ...(content.history || [])].slice(0, NEWS_EDIT_LIMIT),
    redoHistory: undo ? [newsVersion(content, now), ...(content.redoHistory || [])].slice(0, NEWS_EDIT_LIMIT) : source.slice(1, NEWS_EDIT_LIMIT),
    editGroup: null, editAt: 0 };
}

export function isNewsBatchDone(status) {
  return ['succeeded', 'failed', 'partial', 'cancelled'].includes(status);
}
