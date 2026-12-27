import { missingRequiredFields } from '../utils/wechatRequiredFields';
import { docToPlainText, listRawPhotos, unproxyWeChatImages } from './docModel';
import { isPlaceholderImage } from './imagePlaceholders';
import { deliveryPhotoId, renderClipboardArticle } from './wechatExport';
import { openCoverImage } from './coverFile';

const PLACEHOLDER = /\{\{[^}]+\}\}/;
const WECHAT_IMAGE_HOSTS = new Set(['mmbiz.qpic.cn', 'mmbiz.qlogo.cn', 'mp.weixin.qq.com']);

function fragment(html) {
  // A detached template doesn't load images or run links from the draft.
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content;
}

const missingId = '无法核对图库编号，请重新选图';
function imageProblem(value, photoId) {
  const src = String(value || '').trim();
  if (!src) return '有图片缺少地址';
  if (isPlaceholderImage(src)) return '有占位图待替换';
  if (/^data:image\//i.test(src)) return '有内嵌图片，公众号粘贴时可能失效';
  if (/^blob:/i.test(src)) return '有临时图片地址，需重新选图';
  const id = deliveryPhotoId(src, photoId);
  if (id !== undefined) return id ? '' : missingId;
  try {
    const url = new URL(src);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '有不安全的图片地址';
    return WECHAT_IMAGE_HOSTS.has(url.hostname) ? '' : '有外链图片，公众号可能无法转存';
  } catch {
    return '有非完整图片地址，公众号粘贴时可能失效';
  }
}

function linkProblem(value) {
  const href = value.trim();
  if (!href || href.startsWith('#') || /^(mailto|tel):/i.test(href)) return '';
  try {
    const url = new URL(href);
    if (url.protocol === 'https:' && !url.username && !url.password) return '';
    return '有不安全的正文链接，请核对地址';
  } catch {
    return '有非完整的正文链接，粘贴后请核对';
  }
}

export function inspectClipboardOutput({ html, imageCount, diagnostics, imageSources }) {
  const urls = imageSources ?? [...fragment(html).querySelectorAll('img')].map(img => img.getAttribute('src')?.trim());
  return {
    missingImages: diagnostics ? diagnostics.reduce((total, item) => total + item.missingImages, 0)
      : Math.max(0, imageCount - urls.length),
    hasPlaceholder: diagnostics ? diagnostics.some(item => item.hasPlaceholder) : PLACEHOLDER.test(html),
    imageProblems: [...new Set([...urls.map(url => imageProblem(url)).filter(Boolean),
      ...(diagnostics?.some(item => item.retainedSvgCrop) ? ['复杂 SVG 裁切保留了原样式，普通粘贴可能丢失'] : [])])],
  };
}

async function probeCover(src, photoId, headers, signal) {
  const request = new AbortController();
  const abort = () => request.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 5000);
  try {
    if (signal?.aborted) return null;
    const cover = await openCoverImage(src, headers, request.signal, photoId);
    cover.release();
    return null;
  } catch {
    if (signal?.aborted) return null;
    return request.signal.aborted ? '暂时无法确认封面，请重新检查' : '封面无法加载，可能已失效，请重新选图';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function checkDeliveryCovers(meta, headers, signal) {
  const probes = new Map();
  const covers = [['coverBig', '大图封面'], ['coverSmall', '小图封面']];
  const results = await Promise.all(covers.map(async ([target, label]) => {
    const src = meta[target]?.trim();
    if (!src) return null;
    const coverPhotoId = meta[`${target}PhotoId`];
    const key = JSON.stringify([src, coverPhotoId]);
    if (!probes.has(key)) probes.set(key, probeCover(src, coverPhotoId, headers, signal));
    const problem = await probes.get(key);
    return problem ? { target, label, coverSource: src, coverPhotoId, problems: [problem] } : null;
  }));
  return results.filter(Boolean);
}

function blockPhotos(block) {
  if (block.type === 'imageCard') return [{ url: block.src, photoId: block.photoId }];
  return /<(?:img|image)\b|background-image/i.test(block.html || '') ? listRawPhotos(block.html) : [];
}

// Export may reorder galleries and flatten SVG. Locate by gallery identity in
// the original blocks, never by the exported image's ordinal.
export function failedPhotoIssues(doc, photoIds) {
  const failed = new Set(photoIds);
  return doc.flatMap((block, index) => {
    const replacements = [];
    blockPhotos(block).forEach(({ url, photoId }, position) => {
      if (failed.has(deliveryPhotoId(url?.trim(), photoId))) replacements.push(position);
    });
    if (!replacements.length) return [];
    return [{ target: 'block', uid: block.uid, label: `第 ${index + 1} 块`, replacements,
      problems: [failed.has(null) ? missingId : '图库配图无法核对或已失效，请重新选图'] }];
  });
}

export function checkDelivery({ doc, title, digest, titleLimit, digestLimit, renderOptions }) {
  const issues = [];
  const titleLength = Array.from(title).length;
  const digestLength = Array.from(digest).length;
  const titleProblems = [];
  const digestProblems = [];
  if (!title.trim()) titleProblems.push('标题为空');
  if (titleLength > titleLimit) titleProblems.push(`标题 ${titleLength} 字，超过编辑器建议的 ${titleLimit} 字`);
  if (digestLength > digestLimit) digestProblems.push(`摘要 ${digestLength} 字，超过编辑器建议的 ${digestLimit} 字`);
  if (PLACEHOLDER.test(title)) titleProblems.push('标题有占位文字待填写');
  if (PLACEHOLDER.test(digest)) digestProblems.push('摘要有占位文字待填写');
  if (titleProblems.length) issues.push({ target: 'title', label: '标题', problems: titleProblems });
  if (digestProblems.length) issues.push({ target: 'digest', label: '摘要', problems: digestProblems });

  let section = '';
  let hasBody = false;
  const blockIssues = new Map();
  const imageProblems = new Set();
  const bodyProblems = [];
  function addBlockIssue(index, label, problems) {
    if (!problems.length) return;
    const previous = blockIssues.get(index);
    if (previous) previous.problems.push(...problems);
    else blockIssues.set(index, { target: 'block', uid: doc[index].uid, label, problems });
  }
  const labels = doc.map((block, index) => {
    const html = block.html || '';
    const content = html ? fragment(html) : null;
    const text = block.type === 'imageCard' ? block.caption || '' : docToPlainText([block]);
    const visibleText = content ? content.textContent : block.type === 'divider' ? '' : text;
    const heading = content?.querySelector('h2, h3')?.textContent || (['h2', 'h3'].includes(block.type) ? text : '');
    if (heading.trim()) section = Array.from(heading.trim().replace(/\s+/g, ' ')).slice(0, 24).join('');
    const label = [section, `第 ${index + 1} 块`].filter(Boolean).join(' · ');
    const photos = blockPhotos(block);
    hasBody ||= Boolean(visibleText.replace(/[\s\u200b-\u200d\ufeff]/g, '') || photos.some(({ url }) => !isPlaceholderImage(url?.trim())));
    const problems = new Set();
    if (PLACEHOLDER.test(visibleText) || PLACEHOLDER.test(text)) problems.add('有占位文字待填写');
    const required = missingRequiredFields(text);
    if (required.length) problems.add(`待补字段：${[...new Set(required)].join('、')}`);
    for (const anchor of content?.querySelectorAll('a[href]') || []) {
      const result = linkProblem(anchor.getAttribute('href'));
      if (result) problems.add(result);
    }
    const replacements = [];
    for (const [position, { url, photoId }] of photos.entries()) {
      const result = imageProblem(unproxyWeChatImages(url).replace(/&amp;/g, '&'), photoId);
      if (result) {
        imageProblems.add(result);
        problems.add(result);
        if (result === missingId || isPlaceholderImage(url?.trim())) replacements.push(position);
      }
    }
    addBlockIssue(index, label, [...problems]);
    if (replacements.length) blockIssues.get(index).replacements = replacements;
    return label;
  });
  if (!hasBody) bodyProblems.push('正文为空，请添加文字或配图');

  const rendered = renderClipboardArticle(doc, renderOptions);
  const output = inspectClipboardOutput(rendered);
  bodyProblems.push(...output.imageProblems.filter(problem => !imageProblems.has(problem)));
  for (const { index, missingImages, hasPlaceholder, simplifiedStyle, flattenedSvg, retainedSvgCrop } of rendered.diagnostics) {
    const problems = [];
    if (missingImages) problems.push(`${missingImages} 张图片未进入复制内容`);
    if (hasPlaceholder && !blockIssues.get(index)?.problems.includes('有占位文字待填写')) {
      problems.push('复制内容中有未替换的占位符');
    }
    if (simplifiedStyle) problems.push('原样式无法完整保留稿件内容，复制时改用兼容排版');
    if (flattenedSvg) problems.push('复制时会把 SVG 转为静态图文');
    if (retainedSvgCrop) problems.push('复杂 SVG 裁切保留了原样式，普通粘贴可能丢失');
    addBlockIssue(index, labels[index], problems);
  }
  if (bodyProblems.length) issues.push({ target: 'body', label: '正文', problems: bodyProblems });
  return [...issues, ...[...blockIssues].sort(([a], [b]) => a - b).map(([, issue]) => issue)];
}
