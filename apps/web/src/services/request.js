import { readErrorBody, serverMessage } from './httpError.mjs';
import { requestDeadline } from './requestDeadline';
// src/services/request.js
// 浏览器端的请求封装，基于 fetch
import { assertCurrentSession, getToken, sessionHeaders } from './sessionToken';

const BASE_URL = (typeof window !== 'undefined' && window.__MAMAGE_API_BASE__) || '';

function apiUrl(path) {
  const base = (typeof window !== 'undefined' && window.__MAMAGE_API_BASE__) || BASE_URL;
  return String(base).replace(/\/+$/, '') + path;
}

// Use the backend-provided BASE_URL for asset URLs when available.
// Do NOT automatically fall back to DEFAULT_BASE_URL for relative asset paths —
// when BASE_URL is empty (local dev with proxy), we should keep relative paths.
const ABSOLUTE_API_BASE = BASE_URL || '';
const GATEWAY_STATUSES = new Set([502, 503, 504]);

function waitForGatewayRetry(signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const error = new Error('Request cancelled');
      error.name = 'AbortError';
      reject(error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, 600);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function request(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  let url = apiUrl(path);
  const isFormData = typeof FormData !== 'undefined' && options.data instanceof FormData;

  const trace = typeof window !== 'undefined' && window.__MAMAGE_LOG_REQUESTS && method !== 'GET';
  const started = trace ? Date.now() : 0;
  const supplied = options.headers || {};
  const token = Object.keys(supplied).some(key => key.toLowerCase() === 'authorization') ? null : getToken();
  const headers = sessionHeaders(token, { ...(isFormData ? {} : { 'Content-Type': 'application/json' }), ...supplied },
    path.startsWith('/api/') && !options.accountWorkspace && !options.data?.demo);
  const fetchOpts = { method, headers, credentials: options.credentials || 'same-origin' };

  if (options.cache) fetchOpts.cache = options.cache;
  if (options.redirect === 'error') fetchOpts.redirect = 'error';

  // GET 参数拼接
  if (method === 'GET' && options.data && Object.keys(options.data).length) {
    const qs = new URLSearchParams(Object.entries(options.data).filter(([, value]) => value != null)).toString();
    if (qs) url += (path.includes('?') ? '&' : '?') + qs;
  } else if (options.data) {
    // FormData 交给浏览器补 multipart boundary；其他请求默认发送 JSON。
    fetchOpts.body = isFormData ? options.data : JSON.stringify(options.data);
  }

  const deadline = requestDeadline(options.signal, options.timeoutMs);
  const { signal } = deadline;
  if (signal) fetchOpts.signal = signal;
  let status;
  const checkAccount = () => {
    if (token) assertCurrentSession(token);
  };
  try {
    let res = await fetch(url, fetchOpts);
    status = res.status;
    checkAccount();
    // Only explicitly opted-in status reads can be replayed, never writes or streams.
    if (options.retryGateway === true && method === 'GET' && !options.readResponse
      && GATEWAY_STATUSES.has(res.status)) {
      await res.body?.cancel();
      await waitForGatewayRetry(signal);
      checkAccount();
      res = await fetch(url, fetchOpts);
      status = res.status;
      checkAccount();
    }
    const result = await readResponse(res, options.readResponse);
    checkAccount();
    return result;
  } catch (err) {
    checkAccount();
    throw deadline.error(err);
  } finally {
    deadline.close();
    if (trace && (!token || token === getToken())) {
      const resource = /^\/api\/(photos|projects|upload|users|news|workspaces|folders|video-projects)(?:[/?]|$)/.exec(path)?.[1] || 'api';
      const log = Array.isArray(window.__MAMAGE_POST_LOGS) ? window.__MAMAGE_POST_LOGS : [];
      log.unshift({ time: started, method, resource, status, durationMs: Date.now() - started });
      window.__MAMAGE_POST_LOGS = log.slice(0, 200);
    }
  }
}

async function readResponse(res, reader) {
  if (!res.ok) {
    const text = await res.text();
    const body = readErrorBody({ body: text });
    const fallback = GATEWAY_STATUSES.has(res.status) ? '服务暂时不可用，请稍后重试'
      : res.status === 401 ? '登录已过期，请重新登录'
        : res.status === 403 ? '没有操作权限'
          : res.status === 404 ? '请求的内容不存在'
            : res.status === 429 ? '请求过于频繁，请稍后重试'
              : `请求失败（${res.status}），请稍后重试`;
    const err = new Error(serverMessage(body) || fallback);
    err.status = res.status;
    err.body = text;
    err.details = body;
    throw err;
  }

  const ct = res.headers.get('content-type') || '';
  if (typeof reader === 'function') return reader(res);
  if (ct.includes('application/json')) return rewriteMediaUrlsDeep(await res.json());
  return res.text();
}

// ---------------------------------------------------------------------------
// 内网直连模式：API 返回的媒体地址是绝对公网域名(UPLOAD_BASE_URL)，导致校内从
// http://10.100.83.67:3000 打开时，图片/视频/下载仍绕 Cloudflare 隧道(实测 1.2MB/s vs 内网 9MB/s)。
// 这里在 JSON 返回的唯一收口做深改写：页面 host 与媒体地址 host 不同时，把
// "https?://<别的host>/api/image/..." 改成同源相对路径 → 浏览器自动走当前(内网)入口。
// 从公网域名打开时 host 相同 → 原样不动，公众号导出等依赖绝对地址的场景不受影响。
// 签名(?e=&s=)按 key 路径计算、与 host 无关，改写后仍有效。
// ---------------------------------------------------------------------------
const PAGE_HOST = (typeof window !== 'undefined' && window.location) ? window.location.host : '';
const ABS_MEDIA_RE = /^https?:\/\/([^/]+)(\/api\/image\/.+)$/i;

function rewriteMediaUrlsDeep(value) {
  if (!PAGE_HOST) return value;
  if (typeof value === 'string') {
    const m = value.match(ABS_MEDIA_RE);
    return (m && m[1].toLowerCase() !== PAGE_HOST.toLowerCase()) ? m[2] : value;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = rewriteMediaUrlsDeep(value[i]);
    return value;
  }
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) value[k] = rewriteMediaUrlsDeep(value[k]);
    return value;
  }
  return value;
}

function resolveAssetUrl(src) {
  if (!src) return src;
  // 防御：后端某些接口会把封面描述成对象（{path,id}），这里只处理字符串，避免整页崩掉。
  if (typeof src !== 'string') return '';
  if (/^https?:\/\//i.test(src)) return src;
  const normalized = src.startsWith('/') ? src : `/${src}`;
  // Prefer an explicitly configured COS base for public assets if provided.
  // Allows deployment to serve static files from cloud storage rather than the API host.
  const cosBase = (typeof window !== 'undefined' && window.__MAMAGE_COS_BASE__) ? window.__MAMAGE_COS_BASE__ : '';
  if (cosBase) return `${cosBase.replace(/\/+$/, '')}${normalized}`;

  // If ABSOLUTE_API_BASE is provided (from backend or window.__MAMAGE_API_BASE__), prefix it.
  // Otherwise return a relative path so local dev/proxy works.
  return ABSOLUTE_API_BASE ? `${ABSOLUTE_API_BASE}${normalized}` : normalized;
}

// rewriteMediaUrlsDeep 导出给"不走 request() 封装的裸 fetch"用（分享页 App 加载器/拍照找我等），
// 否则内网入口打开时这些响应里的媒体地址不会被改写、仍绕公网隧道
export { BASE_URL, ABSOLUTE_API_BASE, apiUrl, request, resolveAssetUrl, rewriteMediaUrlsDeep };
