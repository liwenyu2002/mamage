const { parsed, hash } = require('./wechat_monitor_content');
const { assertAllowedWechatUrl } = require('./wechat_article_source');
const { wechatContent } = require('./activity_article_content');
const { sizeSQL, isLayoutlessEdition } = require('./activity_archive_storage');
const dao = require('./queries/activity_assets');

const paragraphs = text => (text || '').split(/\n+/).map(line => line.trim()).filter(Boolean)
  .map(text => ({ type: 'paragraph', text }));
// Alt belongs to the reader's image block. Only text blocks (including
// publisher captions) can supply original material for writing and review.
const plainText = blocks => blocks.filter(block => block.type !== 'image').map(block => block.text).filter(Boolean).join('\n');

// Keep candidate-only evidence out of reading copies without mutating the source.
function archiveBlocks(blocks) {
  let result = blocks;
  for (let i = 0; i < blocks.length; i++) {
    if (!Object.hasOwn(blocks[i], 'activityWebEvidence')) continue;
    if (result === blocks) result = blocks.slice();
    const { activityWebEvidence, ...block } = blocks[i];
    result[i] = block;
  }
  return result;
}

function prepareStored(row, includeLayout) {
  row.blocks = parsed(row.blocks, []);
  // Keep the exact reference for conditional updates. A proven layoutless
  // object must not suppress the reader's plain-text formatting.
  row.readerLayout = includeLayout && row.layout && !isLayoutlessEdition(row) ? row.layout : undefined;
}

async function storedContent(db, article, row, persist) {
  const original = row.blocks;
  // The review can cascade away with its candidate while the archive survives.
  const blocks = archiveBlocks(original);
  // Album copies read the saved JSON directly. Only repair the exact linked
  // edition on a writable load, leaving concurrent edits and plain_text intact.
  if (persist && blocks !== original) {
    await db.query(`UPDATE activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
      SET c.blocks=? WHERE c.asset_id=? AND a.state='linked' AND a.event_id=?
        AND BINARY a.source_url=BINARY ? AND c.blocks=CAST(? AS JSON)`,
    [JSON.stringify(blocks), article.id, article.eventId, article.url, JSON.stringify(original)]);
  }
  return { blocks, partial: Boolean(row.partial),
    ...(row.readerLayout && { layout: row.readerLayout }) };
}

// A concurrent first reader can already have committed a different edition.
// Only completeTextArchive may promote a feed excerpt after checking its text.
async function saveFirstEdition(db, article, content, columns, includeLayout) {
  const { blocks, partial, layout } = content;
  const binding = `a.id=? AND a.state='linked' AND a.event_id=? AND BINARY a.source_url=BINARY ?
    AND a.revision_id <=> ?`;
  const params = [article.id, article.eventId, article.url, article.revisionId ?? null];
  try {
    const [result] = await db.query(`INSERT INTO activity_article_archives (asset_id,blocks,plain_text,wechat_layout,partial)
      SELECT a.id,?,?,?,? FROM activity_assets a WHERE ${binding}`,
    [JSON.stringify(blocks), plainText(blocks), layout || null, partial ? 1 : 0, ...params]);
    return result.affectedRows === 0 ? null : { content, inserted: true };
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY') throw error;
    // A locking read sees the winner even inside a repeatable-read transaction.
    const [[winner]] = await db.query(`SELECT ${columns} FROM activity_assets a
      JOIN activity_article_archives c ON c.asset_id=a.id WHERE ${binding} FOR SHARE`, params);
    if (!winner) return;
    prepareStored(winner, includeLayout);
    return { content: await storedContent(db, article, winner, true), inserted: false,
      imageKeys: winner.imageKeys, imageBytes: winner.imageBytes };
  }
}

// The monitor's text includes line breaks from wrappers and sometimes the
// headline removed by the reader. Require every surviving block in order:
// a longer but differently worded revision is not evidence of missing text.
function missingRevisionText(blocks, text, title) {
  const compact = value => value.normalize('NFKC').replace(/[\s\u200b\ufeff]/g, '');
  const full = compact(text);
  const body = compact(plainText(blocks));
  if (!body) return true;
  if (full.length <= body.length) return false;
  const headline = compact(title || '');
  if (headline && full.startsWith(headline)) {
    const words = value => value.replace(/[^\p{L}\p{N}]/gu, '');
    if (words(full.slice(headline.length)) === words(body)) return false;
  }
  let offset = 0, missing = false;
  for (const block of blocks) {
    if (!block.text) continue;
    const part = compact(block.text);
    const start = full.indexOf(part, offset);
    if (start < 0) return false;
    if (start > offset && /[\p{L}\p{N}]/u.test(full.slice(offset, start))) missing = true;
    offset = start + part.length;
  }
  return missing || /[\p{L}\p{N}]/u.test(full.slice(offset));
}

function fromRevision(article, snapshot) {
  try {
    assertAllowedWechatUrl(article.url);
    const content = wechatContent({ ...article, blocks: snapshot.blocks });
    if (content?.blocks.length && snapshot.plainText?.trim() &&
        missingRevisionText(content.blocks, snapshot.plainText, article.title)) {
      // The pinned revision still has text but no reliable paragraph positions.
      const images = content.blocks.filter(block => block.type === 'image');
      return { blocks: [...paragraphs(snapshot.plainText), ...images], partial: true };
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

async function restoreLayout(db, article, current, snapshot, persist, previousLayout) {
  const pinned = article.revisionId != null && String(snapshot?.id) === String(article.revisionId) &&
    snapshot.url === article.url ? fromRevision(article, snapshot) : null;
  const source = verifiedRecovery(current, pinned);
  if (!source) return current;
  const { blocks, layout, partial = false } = source;
  if (!persist) return { blocks, layout, partial };
  const [result] = await db.query(`UPDATE activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
    SET c.wechat_layout=?,c.blocks=?,c.plain_text=IF(OCTET_LENGTH(c.plain_text)=0,?,c.plain_text),c.partial=?
    WHERE c.asset_id=? AND a.state='linked' AND a.revision_id=?
      AND BINARY c.wechat_layout <=> BINARY ? AND c.partial=? AND c.blocks=CAST(? AS JSON)`,
  [layout || null, JSON.stringify(blocks), plainText(blocks), partial ? 1 : 0, article.id,
    article.revisionId, previousLayout ?? null, current.partial ? 1 : 0, JSON.stringify(current.blocks)]);
  return result.affectedRows ? { blocks, layout, partial } : current;
}

// A re-link can leave the asset in the same state. Match the last decision
// seen at read time since confirmation appends its 'linked' entry after saving.
const lastReview = `SELECT h.id FROM activity_history h WHERE h.event_id=a.event_id
  AND h.asset_id=a.id AND h.action IN ('linked','pending','excluded') ORDER BY h.id DESC LIMIT 1`;

// A feed can arrive before the editor verifies the illustrated edition. Upgrade
// only matching text, never a pinned revision or an archive that already has images.
async function completeTextArchive(db, article, current, report, row) {
  if (!current.partial || article.revisionId || article.webId || report?.partial || !report?.publisher ||
      report.url !== article.url || report.title !== article.title || report.publishedAt !== article.publishedAt ||
      !report.blocks?.some(b => b.type === 'image') || current.blocks.some(b => b.type !== 'paragraph')) return current;
  const comparable = text => text.normalize('NFKC').replace(/[\s“”"‘’\u200b\ufeff]/g, '');
  const { blocks, layout } = report;
  const previous = plainText(current.blocks), next = plainText(blocks);
  const text = comparable(previous);
  if (!text || text !== comparable(next)) return current;
  const { eventId = row.eventId, intelId = row.intelId, editionVersion = row.editionVersion } = article;
  // Only the exact projection of the old blocks belongs to the importer.
  // Preserve independent corrections, including edits made since the read.
  const [result] = await db.query(`UPDATE activity_article_archives c JOIN activity_assets a ON a.id=c.asset_id
    LEFT JOIN activity_intel_reviews ir ON ir.asset_id=a.id
    LEFT JOIN activity_web_reviews wr ON wr.asset_id=a.id
    SET c.wechat_layout=?,c.blocks=?,
      c.plain_text=IF(OCTET_LENGTH(c.plain_text)=0 OR BINARY c.plain_text=BINARY ?,?,c.plain_text),
      c.partial=0,c.saved_at=CURRENT_TIMESTAMP
    WHERE c.asset_id=? AND a.event_id=? AND a.state='linked' AND (${lastReview} FOR SHARE) <=> ?
      AND a.article_id IS NULL AND a.revision_id IS NULL AND wr.asset_id IS NULL
      AND ir.intel_id <=> ? AND BINARY ir.version <=> BINARY ?
      AND BINARY a.source_url=BINARY ? AND BINARY a.title=BINARY ? AND a.published_at <=> ?
      AND BINARY c.wechat_layout <=> BINARY ? AND c.partial=1 AND c.blocks=CAST(? AS JSON)`,
  [layout || null, JSON.stringify(blocks), previous, next, article.id, eventId, row.reviewId ?? null,
    intelId ?? null, editionVersion ?? null, article.url, article.title, article.publishedAt ?? null,
    row.layout ?? null, JSON.stringify(current.blocks)]);
  return result.affectedRows ? { blocks, layout, partial: false } : current;
}

// The caller has already checked every album binding and the linked state.
// No external reads inside this transaction, including during confirmation.
async function loadArchives(db, ctx, articles, {
  includeLayout = false, persist = true, capture = false, approvedReport, matchVersion = false, deferFirstFeedCapture = false,
} = {}) {
  if (!articles.length) return;
  const upgrading = capture && persist && articles.some(({ revisionId, webId, url }) =>
    !revisionId && !webId && (approvedReport?.url === url || ctx.reports?.get(url)?.publisher));
  const layoutSQL = includeLayout ? 'c.wechat_layout AS layout,'
    : upgrading ? 'IF(c.partial=1,c.wechat_layout,NULL) AS layout,' : '';
  const archiveColumns = `c.blocks,c.partial,${layoutSQL}
      (SELECT JSON_ARRAYAGG(${matchVersion ? 'JSON_ARRAY(p.image_key,p.content_hash)' : 'p.image_key'})
        FROM activity_article_archive_images p WHERE p.asset_id=a.id) AS imageKeys
      ${capture ? `,(SELECT SUM(${sizeSQL('p.bytes')}) FROM activity_article_archive_images p WHERE p.asset_id=a.id) AS imageBytes` : ''}`;
  const [rows] = await db.query(`SELECT a.id,${archiveColumns},
      ${upgrading ? `a.event_id AS eventId,ir.intel_id AS intelId,ir.version AS editionVersion,
        IF(c.partial=1 OR (c.asset_id IS NULL AND i.id IS NOT NULL),(${lastReview}),NULL) AS reviewId,` : ''}
      w.blocks AS webBlocks,w.partial AS webPartial,w.wechat_layout AS webLayout,i.id AS currentFeed,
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
  const requested = [];
  for (const article of articles) {
    const row = stored.get(article.id);
    if (!row) continue;
    if (row.blocks) prepareStored(row, includeLayout);
    if (!article.revisionId) continue;
    row.needsLayout = includeLayout && !!row.blocks && !row.readerLayout && article.url.startsWith('https://mp.weixin.qq.com/s');
    if (!row.blocks || row.needsLayout) requested.push(article);
  }
  const snapshots = await dao.articleSnapshots(db, ctx.scope, requested);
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
    if (row.blocks) content = await storedContent(db, article, row, persist);
    else if (row.webBlocks) content = { blocks: archiveBlocks(parsed(row.webBlocks, [])), partial: !!row.webPartial,
      ...(row.webLayout && { layout: row.webLayout }) };
    else if (snapshot) content = fromRevision(article, snapshot);
    else if (report?.blocks) content = { blocks: report.blocks, partial: false, ...(report.layout && { layout: report.layout }) };
    else if (row.feedText && row.feedText !== article.summary) content = { blocks: paragraphs(row.feedText), partial: true };
    if (!content?.blocks.length) continue;
    let insertedFeed = false;
    if (!row.blocks && persist) {
      const saved = await saveFirstEdition(db, article, content, archiveColumns, includeLayout);
      if (!saved) continue;
      // A duplicate-key winner was not part of our original review snapshot.
      insertedFeed = saved.inserted && !!row.currentFeed && !row.webBlocks && !snapshot && content.partial;
      content = saved.content;
      row.imageKeys = saved.imageKeys ?? row.imageKeys;
      row.imageBytes = saved.imageBytes ?? row.imageBytes;
    }
    if ((row.blocks || insertedFeed) && upgrading && content.partial) {
      content = await completeTextArchive(db, article, content, report || ctx.reports?.get(article.url), row);
    }
    if (row.needsLayout) {
      content = await restoreLayout(db, article, content, snapshot, persist, row.layout);
    }
    if (imageOnly(content.blocks)) content.partial = true;
    const imageKeys = parsed(row.imageKeys, []).sort();
    article.archive = matchVersion
      ? { ...content, imageKeys: imageKeys.map(([key]) => key), matchVersion: hash(imageKeys) }
      : { ...content, imageKeys };
    if (insertedFeed && deferFirstFeedCapture) continue;
    if (capture && (row.blocks || persist) && imageOrder(content.blocks).length) {
      article.capture = { id: article.id, url: article.url, title: article.title, blocks: content.blocks,
        imageKeys: article.archive.imageKeys, imageBytes: Number(row.imageBytes) || 0,
        unverified: Boolean(content.partial) || !content.blocks.some(b => b.text) };
    }
  }
}

async function archiveLinked(db, ctx, eventId, assetId, options) {
  const rows = await dao.linkedArticles(db, ctx.scope, [eventId], assetId);
  // Confirmation dispatches returned captures to the publisher. A newly
  // illustrated feed stays local until an authorized retry uses the saved copy.
  await loadArchives(db, ctx, rows, { ...options, deferFirstFeedCapture: true });
  return rows[0]?.capture;
}

module.exports = { loadArchives, archiveLinked, legacySearchText, recoverPinnedArchiveText, signature };
