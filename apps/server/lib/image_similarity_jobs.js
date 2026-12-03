const { buildInternalMediaUrl } = require('../db');
const { coordinator } = require('./distributed_runtime');

function fetchBuffer(url, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const client = String(url || '').startsWith('https') ? require('https') : require('http');
    const req = client.get(url, (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(new Error(`FETCH_FAILED_${response.statusCode}`));
        return;
      }
      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy(new Error('FETCH_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('FETCH_TIMEOUT')));
    req.on('error', reject);
  });
}

const similarityPending = { normal: [], low: [] };
const similarityQueuedIds = new Set();
let similarityRunning = 0;

async function saveImageEmbedding({ insertedId, thumbRel, thumbBuffer }) {
  const imageSim = require('./image_similarity');
  const buffer = thumbBuffer || await fetchBuffer(buildInternalMediaUrl(thumbRel),
    Number(process.env.IMAGE_SIMILARITY_FETCH_MAX_BYTES || 5 * 1024 * 1024),
    Number(process.env.IMAGE_SIMILARITY_FETCH_TIMEOUT_MS || 15000));
  await imageSim.saveEmbedding(insertedId, await imageSim.encodeImageFromBuffer(buffer));
}

function drainSimilarityQueue() {
  const concurrency = Math.max(1, Math.min(2, Number(process.env.IMAGE_SIMILARITY_POST_UPLOAD_CONCURRENCY) || 1));
  while (similarityRunning < concurrency) {
    const item = similarityPending.normal.shift() || similarityPending.low.shift();
    if (!item) return;
    similarityRunning += 1;
    saveImageEmbedding(item).catch((err) => console.error('[image_similarity] encode/save failed', err && err.message ? err.message : err))
      .finally(() => {
        similarityRunning -= 1;
        similarityQueuedIds.delete(String(item.insertedId));
        setImmediate(drainSimilarityQueue);
      });
  }
}

function enqueueLocalSimilarity({ insertedId, thumbRel, thumbBuffer, priority = 'normal' }) {
  if (!similarityQueuedIds.has(String(insertedId))) {
    similarityQueuedIds.add(String(insertedId));
    similarityPending[priority === 'low' ? 'low' : 'normal'].push({ insertedId, thumbRel,
      thumbBuffer: priority === 'low' ? null : thumbBuffer });
    setImmediate(drainSimilarityQueue);
  }
}

coordinator.register('image-similarity', 'similarity', saveImageEmbedding);

module.exports = { enqueueLocalSimilarity, similarityPendingFor: id => similarityQueuedIds.has(String(id)) };
