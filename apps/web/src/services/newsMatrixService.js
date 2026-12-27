// src/services/newsMatrixService.js
// AI 创作矩阵服务层：渠道元数据常量 + 批次生成/轮询/重试。
// 全部走 services/request（自带 token 头 + JSON 序列化），与后端 /api/ai/news/* 契约对齐。
import { request } from './request';
import { assertCurrentSession, getToken, sessionHeaders } from './sessionToken';
import { prepareNewsSubmission, completeNewsSubmission, rejectNewsBatchSubmission } from '../utils/newsSubmission';
import { imageFileFromResponse } from '../utils/imageFile';

import { CHANNELS } from '../utils/mediaPlatforms';

export function getNewsCapabilities({ signal, headers } = {}) {
  return request('/api/ai/news/capabilities', { headers, signal, timeoutMs: 8000 });
}

// 默认勾选渠道：校园场景最常发的公众号+小红书组合。
const DEFAULT_CHANNEL_KEYS = CHANNELS
  .filter((c) => Array.isArray(c.defaultFor) && c.defaultFor.includes('campus'))
  .map((c) => c.key);

// Keep the same ID through a lost response, including from another tab.
async function submitNewsRequest({ path, data, identity = data, headers, key, valid, retryCount, knownReceipt, confirmNew, allowRejectedCorrection = false }) {
  const token = getToken();
  const intent = await prepareNewsSubmission(key, identity, {
    expectedRetryCount: retryCount, knownReceipt, allowRejectedCorrection,
    confirmNew: () => token === getToken() && confirmNew?.(),
  });
  if (!intent) return null;
  assertCurrentSession(token);
  const { clientRequestId, replay, expectedRetryCount, attempt } = intent;
  let receipt;
  try {
    receipt = await request(path, {
      method: 'POST', data: { ...data, clientRequestId, expectedRetryCount }, headers: sessionHeaders(token, headers), timeoutMs: 60000,
    });
  } catch (error) {
    assertCurrentSession(token);
    const code = error.details?.code;
    if (attempt && (error.status === 422 || (error.status === 429 && code === 4290) ||
        (error.status === 409 && code === 'PHOTO_CONTEXT_CHANGED'))) {
      await rejectNewsBatchSubmission(key, clientRequestId, attempt).catch(() => {});
    }
    if (attempt?.corrected && error.status === 409 && !code) {
      error.message = '这次请求编号可能已有任务，请核对原任务。未自动发起新任务。';
    }
    throw error;
  }
  assertCurrentSession(token);
  if (!valid(receipt)) throw new Error('未收到完整的写稿回执，请重试');
  return { ...receipt, replay, acknowledge: () => completeNewsSubmission(key, clientRequestId, receipt.batchId || receipt.jobId, { attempt }) };
}

function startBatch(payload, headers, draftKey, { knownReceipt, confirmNew } = {}) {
  return submitNewsRequest({
    path: '/api/ai/news/generate/batch', data: payload, headers, key: draftKey, knownReceipt, confirmNew, allowRejectedCorrection: true,
    valid: receipt => receipt?.batchId && Array.isArray(receipt.jobs) && receipt.jobs.length > 0 &&
      receipt.jobs.every(job => job?.jobId && job.channelKey),
  });
}

function retryJob(jobId, headers, draftKey, expectedRetryCount, confirmNew) {
  return submitNewsRequest({
    path: `/api/ai/news/jobs/${encodeURIComponent(jobId)}/retry`,
    identity: { jobId: String(jobId) }, retryCount: expectedRetryCount, data: {}, headers, confirmNew,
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
