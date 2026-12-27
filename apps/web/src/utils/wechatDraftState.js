import { createClientRequestId } from './clientRequestId';
import { readDraftSnapshot as readLocalDraftSnapshot } from './localDraftSnapshot';

export function workflowKey(userId, workspaceId) {
  return userId ? `mamage.wechat.workflow.v1:${userId}:${workspaceId || 'legacy'}` : null;
}

export function wechatDraftKey(userId, workspaceId) {
  return userId ? `wechat-composer-draft.v2:${userId}:${workspaceId || 'legacy'}` : null;
}

export function wechatAiDraftKey(userId, workspaceId) {
  const key = wechatDraftKey(userId, workspaceId);
  return key ? `${key}:ai` : null;
}

export function wechatImportKey(userId, workspaceId) {
  return userId ? `wechat-composer-import.v2:${userId}:${workspaceId || 'legacy'}` : null;
}

export function hasWechatDraft(draft) {
  return Boolean(draft && (String(draft.title || '').trim() || draft.doc?.length || draft.markdown));
}

// A pagehide flush may have saved the layout before the workflow cleared its handoff.
export function resolveWechatDraftLayout(workflow, savedDraft) {
  const pending = workflow?.styled;
  const revision = pending?.sourceDocument?.workspaceLayoutRevision;
  const accepted = revision && revision === savedDraft?.sourceDocument?.workspaceLayoutRevision;
  const staged = workflow?.pendingLayout && hasWechatDraft(pending) && !accepted;
  const savedRevision = savedDraft?.workspaceSavedRevision ?? null;
  const base = pending?.workspaceLayoutBaseRevision;
  const hasSaved = hasWechatDraft(savedDraft);
  return {
    styled: staged || !hasSaved ? pending : savedDraft,
    pendingLayout: staged || (!hasSaved && hasWechatDraft(pending)),
    savedRevision,
    layoutBlocked: Boolean(staged && base !== undefined && base !== savedRevision),
  };
}

export function readDraftSnapshot(key) {
  // The original global record has no account or workspace provenance.
  if (key === 'wechat-composer-draft') return { key, raw: null, draft: null };
  return readLocalDraftSnapshot(key);
}

export { removeDraftSnapshot } from './localDraftSnapshot';

export { createClientRequestId as newArticleId };

export function articleKey(base, id) {
  return base && id ? base + ':article:' + id : base;
}

export function localArticleIds(base, storage) {
  const prefix = base + ':article:';
  return Object.keys(storage).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length))
    .filter(id => /^[a-z0-9-]+$/.test(id));
}

export const ARCHIVE_NAME_LIMIT = 120;

export function compositionName(title, suffix = '') {
  const prefix = String(title || '').trim().slice(0, ARCHIVE_NAME_LIMIT - suffix.length).replace(/[\uD800-\uDBFF]$/, '');
  return prefix + suffix;
}

export function compositionBackupKind({ name, draftKind, isBackup }) {
  if (isBackup === false) return null;
  if (draftKind === 'content') return 'content';
  if (isBackup === true) return 'layout';
  // Previous versions used the localized creation date as part of the filename.
  const match = /·\s*(内容稿|排版稿)\s*·\s*\d{4}[/.-]\d{1,2}[/.-]\d{1,2}(?:\s+.*)?$/.exec(String(name || ''));
  return match ? (match[1] === '内容稿' ? 'content' : 'layout') : null;
}
