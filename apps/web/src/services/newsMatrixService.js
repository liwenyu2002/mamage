// src/services/newsMatrixService.js
// AI 创作矩阵服务层：渠道元数据常量 + 批次生成/轮询/重试。
// 全部走 services/request（自带 token 头 + JSON 序列化），与后端 /api/ai/news/* 契约对齐。
import { request } from './request';
import { prepareNewsSubmission, completeNewsSubmission } from '../utils/newsSubmission';
import { imageFileFromResponse } from '../utils/imageFile';

import { CHANNELS } from '../utils/mediaPlatforms';

export function getNewsCapabilities({ signal, headers } = {}) {
  return request('/api/ai/news/capabilities', { headers, signal, timeoutMs: 8000 });
}

// 默认勾选渠道：校园场景最常发的公众号+小红书组合。
const DEFAULT_CHANNEL_KEYS = CHANNELS
  .filter((c) => Array.isArray(c.defaultFor) && c.defaultFor.includes('campus'))
  .map((c) => c.key);

// Keep a request key across a lost response and only retire it after the editor has
// recorded the receipt. An explicit retry is a different intent from the batch POST.
async function submitNewsRequest({ path, data, identity = data, headers, key, valid, retryCount }) {
  const { clientRequestId, replay, expectedRetryCount } = prepareNewsSubmission(key, identity, retryCount);
  const acknowledge = () => completeNewsSubmission(key, clientRequestId);
  try {
    const receipt = await request(path, {
      method: 'POST', data: { ...data, clientRequestId, expectedRetryCount }, headers, timeoutMs: 60000,
    });
    if (!valid(receipt)) throw new Error('未收到完整的写稿回执，请重试');
    return { ...receipt, replay, acknowledge };
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) acknowledge();
    throw error;
  }
}

function startBatch(payload, headers, draftKey) {
  return submitNewsRequest({
    path: '/api/ai/news/generate/batch', data: payload, headers, key: draftKey,
    valid: receipt => receipt?.batchId && Array.isArray(receipt.jobs) && receipt.jobs.length > 0 &&
      receipt.jobs.every(job => job?.jobId && job.channelKey),
  });
}

function retryJob(jobId, headers, draftKey, expectedRetryCount) {
  return submitNewsRequest({
    path: `/api/ai/news/jobs/${encodeURIComponent(jobId)}/retry`,
    identity: { jobId: String(jobId) }, retryCount: expectedRetryCount, data: {}, headers,
    key: draftKey ? `${draftKey}:retry:${jobId}` : undefined,
    valid: receipt => String(receipt?.jobId) === String(jobId) && Boolean(receipt?.status),
  });
}

// 查询批次状态（含每个渠道 job 的状态与已完成的结果），用于 2.5s 轮询。
// resp: { batchId, status, jobs: [{ jobId, channelKey, status, error, result }] }
async function getBatch(batchId, options = {}) {
  // The editor receives any missing results on the first authorized progress read.
  const data = options.recover ? { recover: 1, summary: 1 } : options.progress
    ? { progress: 1, verifySources: options.verifySources ? 1 : undefined,
      received: options.received?.length ? options.received.join(',') : undefined } : undefined;
  return request(`/api/ai/news/batches/${encodeURIComponent(batchId)}`, {
    method: 'GET', headers: options.headers, signal: options.signal, data, cache: 'no-store',
  });
}

export function checkNewsFacts(payload, { headers, signal } = {}) {
  return request('/api/ai/news/check', { method: 'POST', data: payload, headers, signal, timeoutMs: 15000 });
}

export function getNewsJobReferences(jobId, { headers, signal } = {}) {
  return request(`/api/ai/news/jobs/${encodeURIComponent(jobId)}/references`, { headers, signal });
}

export function listRecoverableWechatDrafts(signal, headers) {
  return request('/api/ai/news/recoverable-drafts', { method: 'GET', signal, headers });
}

export function discardRecoverableWechatDraft(batchId, headers) {
  return request(`/api/ai/news/recoverable-drafts/${encodeURIComponent(batchId)}`, { method: 'DELETE', headers });
}

// 单个失败渠道重试：复用原 prompt 重新入队，返回 { jobId, status: 'pending' }。
export { CHANNELS, DEFAULT_CHANNEL_KEYS, startBatch, getBatch, retryJob };

export function renderNewsPreview(payload, headers, signal) {
  return request('/api/ai/news/render-preview', {
    method: 'POST', data: payload, headers, signal, timeoutMs: 30000,
    readResponse: async response => {
      const { blob, format } = await imageFileFromResponse(response, 64 * 1024 * 1024);
      if (format !== 'png' || blob.type !== 'image/png') throw new Error('未收到长图');
      return blob;
    },
  });
}
