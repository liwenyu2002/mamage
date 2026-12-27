const { canonicalUrl, dateTimestamp, invalid } = require('./wechat_monitor_content');
const { isXiaohongshuHost, xiaohongshuNoteUrl } = require('./editor_shared/xiaohongshu.mjs');

function id(value) {
  if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw invalid('INVALID_ID', '编号无效');
  }
  return Number(value);
}

function field(value, label, max, optional = false) {
  if (value == null && optional) return '';
  const text = typeof value === 'string' ? value.trim() : '';
  if (typeof value !== 'string' || (!text && !optional) || text.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
    throw invalid('INVALID_ACTIVITY_FIELD', '请检查' + label + '，最多 ' + max + ' 个字符');
  }
  return text;
}

function date(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(value)) throw invalid('INVALID_DATE', '日期格式应为 YYYY-MM-DD');
  dateTimestamp(value);
  return value;
}

// Only store links. Neither preview nor approval fetches a user-controlled URL.
function normalizeUrl(raw) {
  const value = field(raw, '原文链接', 8192);
  const bad = () => invalid('INVALID_ACTIVITY_URL', '请填写不含账号、密码或访问凭据的公开网页链接');
  if (!/^https?:\/\/[^/?#\s]/i.test(value) || /[\r\n\t\\]/.test(value)) throw bad();
  let url;
  try { url = new URL(value); } catch { throw bad(); }
  if (!url.hostname || url.username || url.password) throw bad();
  if (isXiaohongshuHost(url.hostname)) {
    const note = xiaohongshuNoteUrl(value);
    if (!note) throw bad();
    return note;
  }
  if (url.hostname === 'mp.weixin.qq.com') {
    url = new URL(canonicalUrl(value));
    if (url.searchParams.has('signature')) throw bad();
  } else {
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.*|fbclid|gclid|spm|sessionid)$/i.test(key)) url.searchParams.delete(key);
    }
    const hashParams = new URLSearchParams(url.hash.slice(1).split('?').pop());
    for (const key of [...url.searchParams.keys(), ...hashParams.keys()]) {
      if (/^(token|xsectoken|accesstoken|refreshtoken|idtoken|appmsgtoken|passticket|apikey|authorization|auth|authkey|password|secret|clientsecret|cookie|session|sessionid|signature|xamzsignature|xamzcredential|xamzsecuritytoken)$/i
        .test(key.replace(/[-_]/g, ''))) throw bad();
    }
    if (!url.hash.startsWith('#/')) url.hash = '';
  }
  return field(url.href, '原文链接', 2048);
}

function assetValues(body) {
  const url = normalizeUrl(body.url);
  if (!['公众号', '官网新闻', '小红书', '视频号', '其他'].includes(body.channel)) throw invalid('INVALID_CHANNEL', '请选择渠道');
  const note = xiaohongshuNoteUrl(url);
  if (!note && body.channel === '小红书') throw invalid('INVALID_ACTIVITY_URL', '请填写小红书笔记链接或分享短链');
  return {
    url, title: field(body.title, '报道标题', 255).replace(/[\r\n]+/g, ' '),
    channel: note ? '小红书' : body.channel, summary: field(body.summary, '报道要点', 1000, true), publishedAt: date(body.publishedAt),
  };
}

// Discovery is a route into the library. Keep the actual publishing channel
// for article cards, channel filters and materials generated from them.
function webPublication(url) {
  if (xiaohongshuNoteUrl(url)) return { channel: '小红书', sourceLabel: '小红书' };
  if (/^https:\/\/mp\.weixin\.qq\.com\/s(?:\/[^/?#]|\?)/.test(url)) {
    return { channel: '公众号', sourceLabel: '公众号' };
  }
  return { channel: '其他', sourceLabel: '全网报道' };
}

function materialText(event, assets) {
  const selected = assets.filter(item => item.state === 'linked');
  if (!selected.length) return '';
  const lines = [event.name + (event.date ? '（活动日期 ' + event.date + '）' : ''), '以下报道供核实活动事实。预告仅代表原计划，关联不代表照片已刊用。'];
  for (const item of selected) {
    lines.push('', [item.channel, item.title, item.publishedAt && '发布于 ' + item.publishedAt].filter(Boolean).join(' · '));
    if (item.stale) lines.push('原文已有更新，下列内容来自确认时的版本，请复核。');
    if (item.summary) lines.push(item.summary);
    lines.push(item.url);
  }
  return lines.join('\n');
}

module.exports = { id, field, date, normalizeUrl, assetValues, webPublication, materialText };
