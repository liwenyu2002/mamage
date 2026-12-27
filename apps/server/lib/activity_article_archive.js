const { parsed, hash } = require('./wechat_monitor_content');
const { assertAllowedWechatUrl } = require('./wechat_article_source');
const { wechatContent } = require('./activity_article_content');
const { sizeSQL } = require('./activity_archive_storage');
const dao = require('./queries/activity_assets');

const paragraphs = text => (text || '').split(/\n+/).map(line => line.trim()).filter(Boolean)
  .map(text => ({ type: 'paragraph', text }));
const plainText = blocks => blocks.map(block => block.text || block.alt).filter(Boolean).join('\n');

// An approved reading copy survives subsequent feed changes. A verified full
// article may replace a text-only feed excerpt, but never overwrite a full copy.
async function save(db, assetId, { blocks, partial, layout }) {
  if (!blocks.length) return;
  await db.query(`INSERT INTO activity_article_archives (asset_id,blocks,plain_text,wechat_layout,partial)
    SELECT id,?,?,?,? FROM activity_assets WHERE id=? AND state='linked'
    ON DUPLICATE KEY UPDATE
      blocks=IF(partial=1 AND VALUES(partial)=0,VALUES(blocks),blocks),
      plain_text=IF(partial=1 AND VALUES(partial)=0,VALUES(plain_text),plain_text),
      wechat_layout=IF(partial=1 AND VALUES(partial)=0,VALUES(wechat_layout),wechat_layout),
      saved_at=IF(partial=1 AND VALUES(partial)=0,CURRENT_TIMESTAMP,saved_at),
      partial=LEAST(partial,VALUES(partial))`, [JSON.stringify(blocks), plainText(blocks), layout || null, partial ? 1 : 0, assetId]);
}

function fromRevision(article, snapshot) {
  try {
    assertAllowedWechatUrl(article.url);
    const content = wechatContent({ ...article, blocks: snapshot.blocks });
    if (content?.blocks.length && !content.blocks.some(b => b.text) && snapshot.plainText?.trim()) {
      // The pinned revision still has text but no reliable paragraph positions.
      return { blocks: [...paragraphs(snapshot.plainText), ...content.blocks], partial: true };
    }
    if (content?.blocks.length) return content;
  } catch { /* A bad legacy block must not make the album unreadable. */ }
  return { blocks: paragraphs(snapshot.plainText), partial: true };
}

const imageOrder = blocks => blocks.filter(b => b.type === 'image').map(b => b.url);
const signature = blocks => hash(blocks.map(b => [b.type, b.url, b.text, b.alt]));
const imageOnly = blocks => blocks.length > 0 && blocks.every(b => b.type === 'image' && !b.alt);

function verifiedRecovery(current, pinned) {
  if (imageOnly(current.blocks) && pinned?.blocks.some(b => b.text) &&
      hash(imageOrder(current.blocks)) === hash(imageOrder(pinned.blocks))) return pinned;
  if (pinned?.layout && !pinned.partial && signature(current.blocks) === signature(pinned.blocks)) {
    return { ...pinned, blocks: current.blocks, partial: current.partial };
  }
}

function recoverPinnedArchiveText(article) {
  const current = { blocks: parsed(article.savedBlocks, []) };
  // revisionBlocks is joined by the pinned revision ID in the search DAO.
  const pinned = article.revisionBlocks && fromRevision(article, { blocks: article.revisionBlocks });
  const source = verifiedRecovery(current, pinned);
  return source ? { original: plainText(source.blocks), partial: Boolean(source.partial) } : null;
}

function legacySearchText(article) {
  return recoverPinnedArchiveText(article)?.original || '';
}

async function restoreLayout(db, article, current, snapshot, persist) {
  const pinned = article.revisionId != null && String(snapshot?.id) === String(article.revisionId) &&
    snapshot.url === article.url ? fromRevision(article, snapshot) : null;
  const source = verifiedRecovery(current, pinned);
  if (!source) return current;
  const { blocks, layout, partial = false } = source;
  if (!persist) return { blocks, layout, partial };
  const [result] = await db.query(`UPDATE activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
    SET c.wechat_layout=?,c.blocks=?,c.plain_text=?,c.partial=?
    WHERE c.asset_id=? AND a.state='linked' AND c.wechat_layout IS NULL AND c.blocks=CAST(? AS JSON)`,
  [layout || null, JSON.stringify(blocks), plainText(blocks), partial ? 1 : 0, article.id, JSON.stringify(current.blocks)]);
  return result.affectedRows ? { blocks, layout, partial } : current;
}

// A feed can arrive before the editor verifies the illustrated edition. Upgrade
// only matching text, never a pinned revision or an archive that already has images.
async function completeTextArchive(db, article, current, report) {
  if (!current.partial || article.revisionId || article.webId || report?.partial || !report?.publisher ||
      report.url !== article.url || report.title !== article.title || report.publishedAt !== article.publishedAt ||
      !report.blocks?.some(b => b.type === 'image') || current.blocks.some(b => b.type !== 'paragraph')) return current;
  const comparable = blocks => plainText(blocks.filter(b => b.text)).normalize('NFKC').replace(/[\s“”"‘’\u200b\ufeff]/g, '');
  const text = comparable(current.blocks);
  if (!text || text !== comparable(report.blocks)) return current;
  const { blocks, layout } = report;
  const [result] = await db.query(`UPDATE activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
    SET c.wechat_layout=?,c.blocks=?,c.plain_text=?,c.partial=0,c.saved_at=CURRENT_TIMESTAMP
    WHERE c.asset_id=? AND a.state='linked' AND c.partial=1 AND c.blocks=CAST(? AS JSON)`,
  [layout || null, JSON.stringify(blocks), plainText(blocks), article.id, JSON.stringify(current.blocks)]);
  return result.affectedRows ? { blocks, layout, partial: false } : current;
}

// The caller has already checked every album binding and the linked state.
// No external reads inside this transaction, including during confirmation.
async function loadArchives(db, ctx, articles, { includeLayout = false, persist = true, capture = false, approvedReport, matchVersion = false } = {}) {
  if (!articles.length) return;
  const [rows] = await db.query(`SELECT a.id,c.blocks,c.partial,${includeLayout ? 'c.wechat_layout AS layout,' : ''}
      w.blocks AS webBlocks,w.partial AS webPartial,w.wechat_layout AS webLayout,i.id AS currentFeed,
      (SELECT JSON_ARRAYAGG(${matchVersion ? 'JSON_ARRAY(p.image_key,p.content_hash)' : 'p.image_key'})
        FROM activity_article_archive_images p WHERE p.asset_id=a.id) AS imageKeys,
      ${capture ? `(SELECT SUM(${sizeSQL('p.bytes')}) FROM activity_article_archive_images p WHERE p.asset_id=a.id) AS imageBytes,` : ''}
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
  const needsLayout = a => includeLayout && !stored.get(a.id)?.layout && a.url.startsWith('https://mp.weixin.qq.com/s');
  const snapshots = await dao.articleSnapshots(db, ctx.scope, articles.filter(a => a.revisionId && (!stored.get(a.id)?.blocks || needsLayout(a))));
  for (const article of articles) {
    const row = stored.get(article.id);
    if (!row) continue;
    if (article.intelId && !row.currentFeed) article.stale = true;
    const snapshot = snapshots.get(article.revisionId);
    const report = approvedReport?.url === article.url ? approvedReport : null;
    if (snapshot && !row.blocks) {
      article.revisionId = snapshot.id;
      article.blocks = snapshot.blocks;
    } else {
      const configured = ctx.reports?.get(article.url);
      if (configured && !configured.publisher) {
        article.illustrationUrls = configured.illustrationUrls;
        article.reportKey = configured.reportKey;
      }
    }
    let content;
    if (row.blocks) content = { blocks: parsed(row.blocks, []), partial: !!row.partial, ...(row.layout && { layout: row.layout }) };
    else if (row.webBlocks) content = { blocks: parsed(row.webBlocks, []), partial: !!row.webPartial,
      ...(row.webLayout && { layout: row.webLayout }) };
    else if (snapshot) content = fromRevision(article, snapshot);
    else if (report?.blocks) content = { blocks: report.blocks, partial: false, ...(report.layout && { layout: report.layout }) };
    else if (row.feedText && row.feedText !== article.summary) content = { blocks: paragraphs(row.feedText), partial: true };
    if (!content?.blocks.length) continue;
    if (!row.blocks && persist) await save(db, article.id, content);
    if (row.blocks && capture && persist && content.partial) {
      content = await completeTextArchive(db, article, content, report || ctx.reports?.get(article.url));
    }
    if (!content.layout && needsLayout(article)) {
      content = await restoreLayout(db, article, content, row.blocks ? snapshot : null, persist);
    }
    if (imageOnly(content.blocks)) content.partial = true;
    const imageKeys = parsed(row.imageKeys, []).sort();
    article.archive = matchVersion
      ? { ...content, imageKeys: imageKeys.map(([key]) => key), matchVersion: hash(imageKeys) }
      : { ...content, imageKeys };
    if (capture && (row.blocks || persist) && imageOrder(content.blocks).length) {
      article.capture = { id: article.id, url: article.url, title: article.title, blocks: content.blocks,
        imageKeys: article.archive.imageKeys, imageBytes: Number(row.imageBytes) || 0,
        unverified: Boolean(content.partial) || !content.blocks.some(b => b.text) };
    }
  }
}

async function archiveLinked(db, ctx, eventId, assetId, options) {
  const rows = await dao.linkedArticles(db, ctx.scope, [eventId], assetId);
  await loadArchives(db, ctx, rows, options);
  return rows[0]?.capture;
}

module.exports = { loadArchives, archiveLinked, legacySearchText, recoverPinnedArchiveText, signature };
