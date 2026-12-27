import { CHANNELS } from './mediaPlatforms';
import { newsDraftKey } from './newsWriterState';
import { parseRecordId } from './recordId';
import { normalizeXhsPages } from './xhsPages.mjs';

// Only these routes reopen a draft by its channel alone. WeChat also needs an article ID.
const sources = ['press_release', 'report_brief', 'xiaohongshu', 'weibo'];

export function relatedNewsDrafts({ userId, workspaceId, channel, storage }) {
  if (!parseRecordId(userId) || (workspaceId !== null && !parseRecordId(workspaceId)) ||
      !CHANNELS.some(item => item.key === channel)) return [];

  const results = [];
  for (const sourceKey of sources) {
    if (sourceKey === channel) continue;
    try {
      const key = newsDraftKey(userId, workspaceId, sourceKey);
      const store = storage === undefined ? globalThis.localStorage : storage;
      const draft = JSON.parse(store.getItem(key));
      // A partial batch can have a usable target even if the primary job failed.
      // selectedChannels describes the next submission, not the available tabs.
      const content = draft?.channelContent?.[channel];
      if (!content) continue;
      const title = content.title ?? '';
      const markdownText = content.markdownText ?? '';
      if (typeof title !== 'string' || typeof markdownText !== 'string') continue;
      if (!title.trim() && !markdownText.trim() && !(channel === 'xiaohongshu' &&
          normalizeXhsPages(content.extra?.xhsPages)?.some(page => page.kind !== 'photo'))) continue;
      const savedAt = Number(draft.savedAt);
      results.push({ sourceKey, title: title.trim(), savedAt: Number.isFinite(savedAt) && savedAt > 0 ? savedAt : 0 });
    } catch { /* An unreadable record must not hide drafts from other editors. */ }
  }
  return results.sort((a, b) => b.savedAt - a.savedAt);
}
