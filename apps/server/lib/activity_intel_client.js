// 仅供获授权的院内服务使用，专用服务凭据由调用方注入，不读取本地凭据。
// 云 Agent 仍须通过 AI 门户的服务端签名代理接入。
const { assetValues, date, field } = require('./activity_values');

const ORIGIN = 'https://intelligence.lab.bza.edu.cn';
const PAGE_SIZE = 20;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 30000;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

function filterText(value, label) {
  const text = field(value, label, 128);
  if (/[\p{Cc}\u2028\u2029]/u.test(text)) throw new Error('情报检索条件无效');
  return text;
}

function validateFeed(feed) {
  if (!feed || typeof feed !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(feed))
    || !Object.hasOwn(feed, 'kind') || !['wechat', 'official'].includes(feed.kind)) {
    throw new Error('情报来源类型无效');
  }
  // 拼错或传空的 account 不能把按账号订阅悄悄扩大成全库主题检索。
  const wechat = feed.kind === 'wechat';
  const allowed = wechat ? ['kind', 'account', 'keyword', 'sourceId'] : ['kind', 'sourceId', 'keyword'];
  if (Reflect.ownKeys(feed).some(key => !allowed.includes(key))) throw new Error('情报来源含未知字段');
  const clean = { kind: feed.kind };
  if (Object.hasOwn(feed, 'keyword')) {
    clean.keyword = filterText(feed.keyword, '公开检索词');
    if (wechat && !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(clean.keyword)) {
      throw new Error('公众号公开检索词至少需要两个文字或数字');
    }
  }
  if (wechat && Object.hasOwn(feed, 'account')) {
    clean.account = filterText(feed.account, '公众号名称');
    if (!/[\p{L}\p{N}]/u.test(clean.account)) throw new Error('请指定公众号名称');
  }
  if (!wechat || Object.hasOwn(feed, 'sourceId')) {
    if (wechat && !clean.keyword) throw new Error('按信源筛选公众号时必须提供公开检索词');
    clean.sourceId = filterText(feed.sourceId, '信源 ID');
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u.test(clean.sourceId)) throw new Error('请指定单个信源 ID');
  }
  if (wechat && !clean.account && !clean.keyword) throw new Error('请指定公众号名称或公开检索词');
  return clean;
}

function pageCursor(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048 || /[\s\p{Cc}]/u.test(value)) {
    throw new Error('情报分页游标无效');
  }
  return value;
}

function pageUrl(feed, from, to, cursor) {
  if (!date(from) || !date(to) || from > to) throw new Error('情报检索日期范围无效');
  const wechat = feed.kind === 'wechat';
  // 仅允许 wechat-mp-posts 和 articles。公众号按北京时间，官网按 UTC 自然日。
  const url = new URL(wechat ? '/api/social-posts/wechat-mp' : '/api/articles', ORIGIN);
  const params = url.searchParams;
  params.set('page_size', PAGE_SIZE);
  params.set('sort_by', 'published_at');
  params.set('order', 'desc');
  params.set('date_from', wechat ? from + 'T00:00:00+08:00' : from);
  params.set('date_to', wechat ? to + 'T23:59:59.999999+08:00' : to);
  if (wechat) {
    // 部分公众号按名称查询会漏稿。有明确的信源 ID 和公开词时，逐页按 ID 本地核验。
    if (feed.account && !feed.sourceId) params.set('account_name', feed.account);
  } else {
    params.set('source_id', feed.sourceId);
    params.set('count_exact', 'false');
    // 单页接口不在翻页中切换标题与全文检索，避免游标失效或漏掉正文命中。
    if (feed.keyword) params.set('keyword_scope', 'all');
  }
  if (feed.keyword) params.set('keyword', feed.keyword);
  if (cursor) params.set('cursor', cursor);
  return url.href;
}

// 只接受 published_at。先校验原始日历日期，避免 Date.parse 自动进位。
function publicationDay(value, wechat) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d\d-\d\d)(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?)(Z|[+-]\d\d:?\d\d)?)?$/.exec(value);
  if (!match) return null;
  const [, day, time, zone] = match;
  date(day);
  if (!zone) return day;
  const ms = Date.parse(day + 'T' + time + zone);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + (wechat ? 8 * 3600000 : 0)).toISOString().slice(0, 10);
}

function text(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim() : '';
}

function limit(value, length) {
  return value.slice(0, length).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

function project(row, feed, from, to) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const wechat = feed.kind === 'wechat';
  // account_name 是上游定向查询条件，部分记录不回传。作者署名不能证明或否定账号归属。
  if (feed.account && row.account_name != null && text(row.account_name) !== feed.account) return null;
  if (feed.sourceId && row.source_id !== feed.sourceId) return null;
  const publishedAt = publicationDay(row.published_at, wechat);
  if (!publishedAt || publishedAt < from || publishedAt > to) return null;

  const summary = text(row.summary);
  const translated = text(row.content_zh), original = text(row.content_text);
  const plainText = limit(translated || original || summary, 2000);
  const originalText = limit(original || translated, 100000);
  const title = text(row.title) || plainText.split('\n', 1)[0];
  if (!title) return null;
  if (feed.keyword) {
    const keyword = feed.keyword.toLowerCase();
    if (![title, translated, original, summary].some(part => part.toLowerCase().includes(keyword))) return null;
  }

  const asset = assetValues({
    title: limit(title, 255), url: row.post_url || row.url, publishedAt,
    channel: wechat ? '公众号' : '官网新闻',
    summary: limit((summary || plainText).replace(/\s+/g, ' '), 200),
  });
  if ((new URL(asset.url).hostname === 'mp.weixin.qq.com') !== wechat) return null;
  return { ...asset, plainText, ...(originalText && originalText !== plainText && { originalText }) };
}

async function readPage(response, url) {
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) {
    throw Object.assign(new Error('情报请求失败'), { status: response.status });
  }
  if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new Error('情报响应过大');
  // Content-Length 可能缺失或仅反映压缩体积，按实际解压后的字节数再限一次。
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, body = '';
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('情报响应过大');
    body += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(body + decoder.decode());
}

async function requestPage(url, operationId, token, fetchImpl) {
  if (typeof operationId !== 'string' || !UUID.test(operationId)) throw new Error('情报操作 ID 无效');
  if (typeof token !== 'string' || token.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error('情报服务授权无效');
  }
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error()); }, TIMEOUT_MS);
    });
    const request = Promise.resolve(fetchImpl(url, {
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'intelligence-engine-api/2',
        Authorization: 'Bearer ' + token, 'X-Intel-Operation-Id': operationId },
    })).then(response => readPage(response, url));
    return await Promise.race([request, timeout]);
  } catch (error) {
    // 不透传请求库异常、响应正文或 JSON 解析错误，它们可能包含敏感信息。
    if (controller.signal.aborted) throw Object.assign(new Error('情报请求超时'), { code: 'TIMEOUT' });
    controller.abort();
    const code = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
      ? 'HTTP_' + error.status : 'REQUEST_FAILED';
    throw Object.assign(new Error('情报请求或响应读取失败'), { code });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPage({ feed, from, to, cursor, operationId, token, fetchImpl = globalThis.fetch }) {
  const source = validateFeed(feed);
  const current = pageCursor(cursor);
  const url = pageUrl(source, from, to, current);
  const page = await requestPage(url, operationId, token, fetchImpl);
  if (!Array.isArray(page?.items) || page.items.length > PAGE_SIZE) throw new Error('情报分页数据无效');
  const nextCursor = pageCursor(page.next_cursor);
  if (nextCursor && nextCursor === current) throw new Error('情报分页游标未推进');
  const items = [];
  for (const row of page.items) {
    try {
      const item = project(row, source, from, to);
      if (item) items.push(item);
    } catch (error) {
      // 单条日期、链接等字段不合法只影响本条。
      if (error.status !== 400) throw new Error('情报条目处理失败');
    }
  }
  // 防止异常上游回显授权串，尤其不能作为游标进入下一页 URL。
  if (nextCursor?.includes(token) || items.some(item => Object.values(item).some(value => value.includes(token)))) {
    throw new Error('情报响应含敏感信息');
  }
  return { items, nextCursor, skipped: page.items.length - items.length };
}

module.exports = { project, fetchPage, validateFeed };
