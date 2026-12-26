const { parsed, hash, invalid } = require('./wechat_monitor_content');
const { assertAllowedWechatUrl, fetchWechatArticleHtml } = require('./wechat_article_source');
const { wechatContent } = require('./activity_article_content');
const dao = require('./queries/activity_assets');

const paragraphs = text => (text || '').split(/\n+/).map(line => line.trim()).filter(Boolean)
  .map(text => ({ type: 'paragraph', text }));

// An approved reading copy survives subsequent feed changes. A verified full
// article may replace a text-only feed excerpt, but never overwrite a full copy.
async function save(db, assetId, { blocks, partial }) {
  if (!blocks.length) return;
  const text = blocks.map(block => block.text || block.alt).filter(Boolean).join('\n');
  await db.query(`INSERT INTO activity_article_archives (asset_id,blocks,plain_text,partial)
    SELECT id,?,?,? FROM activity_assets WHERE id=? AND state='linked'
    ON DUPLICATE KEY UPDATE
      blocks=IF(partial=1 AND VALUES(partial)=0,VALUES(blocks),blocks),
      plain_text=IF(partial=1 AND VALUES(partial)=0,VALUES(plain_text),plain_text),
      saved_at=IF(partial=1 AND VALUES(partial)=0,CURRENT_TIMESTAMP,saved_at),
      partial=LEAST(partial,VALUES(partial))`, [JSON.stringify(blocks), text, partial ? 1 : 0, assetId]);
}

function fromRevision(article, snapshot) {
  try {
    assertAllowedWechatUrl(article.url);
    const content = wechatContent({ ...article, blocks: snapshot.blocks });
    if (content?.blocks.length) return content;
  } catch { /* A bad legacy block must not make the album unreadable. */ }
  return { blocks: paragraphs(snapshot.plainText), partial: true };
}

// The caller has already checked every album binding and the linked state.
// No external reads inside this transaction, including during confirmation.
async function loadArchives(db, ctx, articles) {
  if (!articles.length) return;
  const [rows] = await db.query(`SELECT a.id,c.blocks,c.partial,w.blocks AS webBlocks,w.partial AS webPartial,i.id AS currentFeed,
      IF(c.asset_id IS NULL,COALESCE(i.original_text,i.plain_text),NULL) AS feedText
    FROM activity_assets a
    LEFT JOIN activity_article_archives c ON c.asset_id=a.id
    LEFT JOIN activity_web_reviews wr ON wr.asset_id=a.id
    LEFT JOIN activity_web_candidates w ON c.asset_id IS NULL AND w.candidate_key=wr.candidate_key
      AND w.scope_key=? AND w.source_url=a.source_url
    LEFT JOIN activity_intel_reviews ir ON ir.asset_id=a.id
    LEFT JOIN activity_intel_articles i ON i.id=ir.intel_id AND i.scope_key=?
      AND i.version=ir.version AND i.source_url=a.source_url
    WHERE a.id IN (?) AND a.state='linked'`, [ctx.scope, ctx.scope, articles.map(a => a.id)]);
  const stored = new Map(rows.map(row => [row.id, row]));
  const snapshots = await dao.articleSnapshots(db, ctx.scope, articles.filter(a => !stored.get(a.id)?.blocks));
  for (const article of articles) {
    const row = stored.get(article.id);
    if (!row) continue;
    if (article.intelId && !row.currentFeed) article.stale = true;
    const snapshot = snapshots.get(article.revisionId || article.url);
    const report = ctx.reports?.get(article.url);
    if (snapshot) {
      article.revisionId = snapshot.id;
      article.blocks = snapshot.blocks;
    } else if (report && !report.publisher) {
      article.illustrationUrls = report.illustrationUrls;
      article.reportKey = report.reportKey;
    }
    let content;
    if (row.blocks) content = { blocks: parsed(row.blocks, []), partial: !!row.partial };
    else if (row.webBlocks) content = { blocks: parsed(row.webBlocks, []), partial: !!row.webPartial };
    else if (snapshot) content = fromRevision(article, snapshot);
    else if (report?.blocks) content = { blocks: report.blocks, partial: false };
    else if (row.feedText && row.feedText !== article.summary) content = { blocks: paragraphs(row.feedText), partial: true };
    if (!content?.blocks.length) continue;
    if (!row.blocks) await save(db, article.id, content);
    article.archive = content;
  }
}

async function archiveLinked(db, ctx, eventId, assetId) {
  await loadArchives(db, ctx, await dao.linkedArticles(db, ctx.scope, [eventId], assetId));
}

const active = new Map();
// Only a reviewed WeChat feed entry can be enriched live. No user-provided
// URL or query parameter can initiate a request to an arbitrary host.
async function enrich(db, article) {
  if (!article.intelId || article.stale || article.revisionId || article.unavailable ||
      (article.archive && !article.archive.partial)) return;
  let url;
  try { url = assertAllowedWechatUrl(article.url).href; } catch { return; }
  const key = hash([article.id, url, article.title]);
  if (!active.has(key)) {
    const pending = fetchWechatArticleHtml(url).then(({ html }) => wechatContent(article, html))
      .catch(() => null).finally(() => active.delete(key));
    active.set(key, pending);
  }
  const content = await active.get(key);
  if (!content?.blocks.length || content.partial) return;
  await save(db, article.id, content);
  article.archive = content;
}

function imageSource(article, key) {
  const block = /^[0-9a-f]{64}$/.test(key) && article.archive?.blocks.find(b =>
    b.type === 'image' && hash(b.url) === key);
  if (!block) throw invalid('IMAGE_NOT_FOUND', '找不到对应配图', 404);
  return block.url;
}

module.exports = { loadArchives, archiveLinked, enrich, imageSource };
