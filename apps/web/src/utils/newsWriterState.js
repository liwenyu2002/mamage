import { eventDateKey as formatNewsDate } from './projectCalendar';
import { parseRecordId } from './recordId';
export function newsDraftKey(userId, workspaceId, channelKey) {
  return userId ? `mamage.aiNewsWriter.draft.v2:${userId}:${workspaceId || 'legacy'}${channelKey ? `:${channelKey}` : ''}` : null;
}

export function splitNewsDraft(draft, channelKey) {
  const { batchId, batchStatus, generationStartedAt, channelJobs, generationBase, processedJobIds,
    pendingResults, channelContent, topicDrafts, activeChannelKey, selectedChannels, ...material } = draft;
  const batchChannels = Object.keys(generationBase || {});
  const jobChannels = Object.keys(channelJobs || {});
  const batchOwner = batchChannels[0] || jobChannels[0] || activeChannelKey || selectedChannels?.[0];
  const ownsBatch = batchId && batchOwner === channelKey;
  const channels = ownsBatch ? [...new Set([channelKey, ...batchChannels, ...jobChannels])] : [channelKey];
  // Only the batch owner can reopen sibling results outside the current selection.
  const topics = Object.fromEntries(Object.entries(topicDrafts || {}).filter(([key]) =>
    channels.includes(key) || (ownsBatch && (channelContent?.[key] || pendingResults?.[key]))));
  return {
    ...material, activeChannelKey: channelKey,
    selectedChannels: channels,
    ...(Object.keys(topics).length && { topicDrafts: topics }),
    channelContent: ownsBatch ? channelContent : channelContent?.[channelKey] ? { [channelKey]: channelContent[channelKey] } : {},
    pendingResults: ownsBatch ? pendingResults : pendingResults?.[channelKey] ? { [channelKey]: pendingResults[channelKey] } : {},
    ...(ownsBatch ? { batchId, batchStatus, generationStartedAt, channelJobs, generationBase, processedJobIds } : {}),
  };
}

function hasDesign(content) {
  const pages = content?.extra?.xhsPages;
  return Array.isArray(pages) && pages.some(page => page?.kind !== 'photo');
}

function hasDelivery(content) {
  return content?.extra?.hashtags?.length || content?.extra?.deliveryPhotoIds || hasDesign(content);
}

function deliveryVersion(content, includePages = true) {
  const { hashtags, deliveryPhotoIds, xhsPages } = content?.extra || {};
  // Keep the existing signature for in-flight jobs saved before page editing.
  if (includePages && hasDesign(content)) return JSON.stringify([hashtags || [], deliveryPhotoIds || null, xhsPages]);
  return hashtags?.length || deliveryPhotoIds
    ? JSON.stringify([hashtags || [], deliveryPhotoIds || null]) : undefined;
}

export function newsGenerationBase(content) {
  const delivery = deliveryVersion(content);
  return { title: String(content?.title || ''), markdown: String(content?.markdownText || ''),
    ...(delivery ? { delivery } : {}) };
}

// A source imported from a published article protects an existing edition,
// including a previous generated version. A retry or late delivery must apply
// the same rule as the initial submit.
export function keepNewsEdition(content, { standalone = true, published = false } = {}) {
  // Design pages are always authored on this device, including in sibling tabs.
  if (hasDesign(content)) return true;
  const { manual, editedByUser, title, markdownText, extra, photos } = content || {};
  return Boolean((published || (standalone && (manual || editedByUser))) && (
    title?.trim() || markdownText?.trim() || extra?.hashtags?.length || extra?.deliveryPhotoIds?.length || photos?.length));
}

// A retry uses the original input even after a published excerpt was added.
// A lost receipt can also deliver the result directly on reopening the draft.
export function newsBatchBase(draft, retryChannel) {
  const base = draft.generationBase || {};
  if (!draft.publicationClips?.length) return base;
  let next = base;
  for (const key of retryChannel ? [retryChannel] : Object.keys(draft.channelJobs || base)) {
    const jobId = draft.channelJobs?.[key]?.jobId;
    if (base[key]?.keepOriginal || draft.processedJobIds?.some(id => String(id) === String(jobId))) continue;
    if (!keepNewsEdition(draft.channelContent?.[key], { published: true })) continue;
    if (next === base) next = { ...base };
    next[key] = { keepOriginal: true };
  }
  return next;
}

export function newsGenerationConflicts(content, base, jobId) {
  if (base?.keepOriginal || (!base && keepNewsEdition(content))) return true;
  const current = newsGenerationBase(content);
  return base ? current.title !== base.title || current.markdown !== base.markdown || current.delivery !== base.delivery
    : Boolean((current.title || current.markdown || current.delivery) && content.sourceJobId !== jobId);
}

export function hasNewsDraft(draft) {
  if (!draft) return false;
  return Boolean(draft.batchId || draft.selectedPhotos?.length || draft.participantChips?.length
    || hasNewsSource(draft.formValues || {}, draft.interviewText) || newsMaterialFromForm(draft.formValues || {})
    || [draft.referenceArticle, draft.advancedPrompt].some(value => typeof value === 'string' && value.trim())
    || Object.values(draft.channelContent || {}).some(content =>
      content?.manual || hasDelivery(content) || [content?.title, content?.markdownText].some(value => typeof value === 'string' && value.trim())));
}

export function importLegacyNewsDraft() {
  // The v1 key was global. Confirmation cannot establish who owns its contents.
  throw new Error('这份旧版草稿没有账号和工作空间归属，原缓存已保留');
}

export { formatNewsDate };

export function newsMaterialFromForm(form = {}) {
  return [['活动', form.eventName], ['日期', formatNewsDate(form.eventDate)], ['地点', form.location],
    ['主办', form.organizer], ['参与', form.participants], ['活动情况', form.highlights]]
    .filter(([, value]) => typeof value === 'string' && value.trim())
    .map(([label, value]) => `${label}：${value.trim()}`).join('\n');
}

export function newsEventDate(rawDate) {
  const date = rawDate ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? `${rawDate}T12:00:00` : rawDate) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

export function restoreNewsForm(form = {}) {
  const eventDate = newsEventDate(form.eventDate);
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
    selectedPhotos: photos.map(({ id, projectId, project_id }) => {
      const expectedProjectId = parseRecordId(projectId ?? project_id);
      return expectedProjectId === null ? { id } : { id, expectedProjectId };
    }),
  };
}

// Only the server can decide whether authorized photos carry enough evidence.
export function canSubmitNewsMaterial(mode, { form, selectedPhotos, interviewText }) {
  if (mode === 'rewrite') return Boolean(form.sourceMaterial);
  return selectedPhotos.length > 0 || Boolean(form.eventName) || hasNewsSource(form, interviewText);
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
  // The first edit after clearing a draft has no saved results yet.
  for (const [key, content] of Object.entries(channelContent || {})) {
    const clean = withoutReport(content);
    if (clean !== content) channelContent = { ...channelContent, [key]: clean };
  }
  for (const [key, pending] of Object.entries(pendingResults || {})) {
    const result = withoutReport(pending.result);
    if (result !== pending.result) pendingResults = { ...pendingResults, [key]: { ...pending, result } };
  }
  return channelContent === draft.channelContent && pendingResults === draft.pendingResults
    ? draft : { ...draft, channelContent, pendingResults };
}

function newsVersion(content, now, next) {
  const { history, redoHistory, editGroup, editAt, ...version } = withoutReport(content);
  // Consecutive edits share a single source. Only keep another full copy
  // where an undo step crosses from one imported document into another.
  if (next && version.original && version.original === next.original) {
    delete version.original;
    version.sameOriginal = true;
  }
  return { ...version, savedAt: now };
}
export function archiveNewsContent(content, now = Date.now(), next) {
  if (!content?.markdownText && !content?.title && !content?.manual && !hasDelivery(content)) return (content?.history || []).slice(0, NEWS_EDIT_LIMIT);
  return [newsVersion(content, now, next), ...(content.history || [])].slice(0, NEWS_EDIT_LIMIT);
}

export function recordNewsEdit(base, next, { group = null, now = Date.now(), record = true, replacingPhotos } = {}) {
  if (base === next) return base;
  // A new source can match the edited text. Save the old original here so
  // earlier sameOriginal entries still resolve to it after a reload.
  const originalChanged = base.original !== next.original &&
    ['label', 'title', 'body'].some(field => base.original?.[field] !== next.original?.[field]);
  // Shared page arrays can contain 60k characters. Skip them on copy-only edits.
  const comparePages = base.extra?.xhsPages !== next.extra?.xhsPages;
  const changed = originalChanged || base.title !== next.title || base.markdownText !== next.markdownText ||
    deliveryVersion(base, comparePages) !== deliveryVersion(next, comparePages);
  if (base.sourceJobId && base.sourceJobId === next.sourceJobId && changed) {
    next = { ...next, editedByUser: true };
  }
  // A cross-platform replacement can have exactly the same text but a
  // different set of pictures. Undo must restore source and output together.
  if (Array.isArray(replacingPhotos) && (base.markdownText || base.title || base.manual || hasDesign(base) || replacingPhotos.length)) {
    const previous = { ...newsVersion(base, now, next), restorePhotos: replacingPhotos };
    return { ...next, history: [previous, ...(base.history || [])].slice(0, NEWS_EDIT_LIMIT),
      redoHistory: [], editGroup: null, editAt: now };
  }
  if (!changed) return { ...next,
    history: base.history || [], redoHistory: base.redoHistory || [], editGroup: base.editGroup, editAt: base.editAt };
  if (!record) return { ...next, history: base.history || [], redoHistory: base.redoHistory || [], editGroup: null, editAt: 0 };
  const joined = !originalChanged && group && group === base.editGroup && now - base.editAt >= 0 && now - base.editAt < 750;
  return { ...next, history: joined ? (base.history || []).slice(0, NEWS_EDIT_LIMIT) : archiveNewsContent(base, now, next),
    redoHistory: [], editGroup: group, editAt: now };
}

export function stepNewsEdit(content, direction, now = Date.now(), currentPhotos) {
  const undo = direction === 'undo', source = undo ? content.history : content.redoHistory;
  if (!source?.length) return content;
  const { restorePhotos, sameOriginal, ...version } = newsVersion(source[0], now);
  if (sameOriginal) version.original = content.original;
  const previous = newsVersion(content, now, version);
  if (Array.isArray(restorePhotos) && Array.isArray(currentPhotos)) previous.restorePhotos = currentPhotos;
  return { ...version, history: undo ? source.slice(1, NEWS_EDIT_LIMIT) : [previous, ...(content.history || [])].slice(0, NEWS_EDIT_LIMIT),
    redoHistory: undo ? [previous, ...(content.redoHistory || [])].slice(0, NEWS_EDIT_LIMIT) : source.slice(1, NEWS_EDIT_LIMIT),
    editGroup: null, editAt: 0 };
}

export function isNewsBatchDone(status) {
  return ['succeeded', 'failed', 'partial', 'cancelled'].includes(status);
}
