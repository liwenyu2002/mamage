import { CHANNELS, isSocialChannel } from './mediaPlatforms';
import { parseRecordId } from './recordId';
import { newsDraftKey } from './newsWriterState';
import { articleKey, hasWechatDraft, readDraftSnapshot, wechatAiDraftKey, wechatDraftKey, workflowKey } from './wechatDraftState';
import { layoutToMarkdown } from './wechatWorkflow';
import { newsPlainText } from './newsPlainText';
import { articleBodyMarkdown } from './newsArticle';
import { socialNote } from './socialNote';
import { xhsManuscriptText } from './xhsCardText.mjs';

const wechatChannel = CHANNELS.find(({ key }) => key === 'wechat_article');

function readLayoutSource(store, draft, edition) {
  if (!draft) return null;
  try {
    const title = String(draft.title || '').trim();
    const markdown = Array.isArray(draft.doc) && draft.doc.length
      ? layoutToMarkdown(draft.doc.filter(block => block?.type !== 'imageCard'))
      : articleBodyMarkdown(draft.markdown, title);
    const body = markdown && newsPlainText(markdown);
    if (!body) return null;
    return {
      id: JSON.stringify([store, 'layout']), title, body, edition,
      name: wechatChannel.name,
      editAt: draft.workspaceSavedRevision ?? draft.composerHistoryRevision ?? draft.savedAt,
      revision: draft.localDraftRevision,
      savedAt: Number(draft.savedAt) || 0,
    };
  } catch { return null; }
}

function currentManualLayout(base) {
  let activeId;
  try { activeId = sessionStorage.getItem(base + ':active-manual'); } catch { /* Try the scoped legacy key. */ }
  const isCurrent = draft => hasWechatDraft(draft) && (draft.dirty || !draft.openId || draft.v < 5);
  if (/^[a-z0-9-]+$/.test(activeId || '')) {
    const snapshot = readDraftSnapshot(articleKey(base, activeId));
    if (isCurrent(snapshot.draft)) return snapshot;
  }
  const snapshot = readDraftSnapshot(base);
  return isCurrent(snapshot.draft) ? snapshot : null;
}

// Read current channel content from known editors. Never enumerate archived article keys.
export function currentManuscriptSources(userId, workspaceId, excludeChannel) {
  if (!parseRecordId(userId) || (workspaceId !== null && !parseRecordId(workspaceId))) return [];
  const { draft: articleId } = readDraftSnapshot(workflowKey(userId, workspaceId) + ':active-article');
  const activeArticleId = typeof articleId === 'string' && /^[a-z0-9-]+$/.test(articleId) ? articleId : '';
  const layouts = [];
  if (excludeChannel !== wechatChannel.key) {
    const guided = readDraftSnapshot(articleKey(wechatAiDraftKey(userId, workspaceId), activeArticleId));
    const manual = currentManualLayout(wechatDraftKey(userId, workspaceId));
    const layout = readLayoutSource(guided.key, guided.draft, '排版稿');
    const handEdited = manual && readLayoutSource(manual.key, manual.draft, '手动排版稿');
    if (layout) layouts.push(layout);
    if (handEdited) layouts.push(handEdited);
  }
  const sources = [];
  for (const origin of CHANNELS) {
    const isWechat = origin === wechatChannel;
    const store = isWechat
      ? articleKey(newsDraftKey(userId, workspaceId), activeArticleId)
      : newsDraftKey(userId, workspaceId, origin.key);
    const { draft } = readDraftSnapshot(store);
    if (!draft?.channelContent) continue;
    for (const { key, name } of CHANNELS) {
      if (key === excludeChannel) continue;
      // The unqualified legacy record may hold drafts since cleared in standalone editors.
      if (isWechat && !activeArticleId && key !== origin.key) continue;
      const content = draft.channelContent[key];
      const cardDraft = key === 'xiaohongshu' && content?.extra?.xhsPages;
      if (typeof content?.markdownText !== 'string' && !(cardDraft && content.markdownText == null)) continue;
      try {
        const headline = String(content.title || '').trim();
        const note = isSocialChannel(key) ? socialNote(content, key, []) : null;
        const text = note ? note.text : newsPlainText(articleBodyMarkdown(content.markdownText, headline));
        const { title, body } = note?.xhsPages ? xhsManuscriptText(note.xhsPages, headline, text)
          : { title: headline, body: text };
        if (body.trim()) sources.push({
          id: JSON.stringify([store, key]), editAt: content.editAt, revision: draft.localDraftRevision,
          title, name, originName: origin.name,
          ...(isWechat && key === origin.key ? { edition: '内容稿' } : {}),
          body, savedAt: Number(draft.savedAt) || 0,
        });
      } catch { /* A damaged draft must not block other sources. */ }
    }
  }
  const wechatTexts = new Set();
  // An unchanged layout and its source content are a single excerpt choice.
  return [...layouts, ...sources.sort((a, b) => b.savedAt - a.savedAt)].filter(source => {
    if (!source.edition) return true;
    const text = JSON.stringify([source.title, source.body]);
    if (wechatTexts.has(text)) return false;
    wechatTexts.add(text);
    return true;
  });
}

export { currentManuscriptSources as currentVideoSources };
