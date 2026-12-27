import React from 'react';
import { Modal, Button } from './ui';
import { articleBodyMarkdown, articleTitle } from './utils/newsArticle';
import { parseNewsMarkdown } from './utils/newsMarkdown';
import { indexArticlePhotoReferences } from './utils/newsPhotoSelection';
import { getPhotoId } from './utils/photoMedia';
import { isSocialChannel } from './utils/mediaPlatforms';
import { socialNote } from './utils/socialNote';
import { xhsPageKey } from './utils/xhsPages.mjs';
import './NewsResultComparison.css';

function articleVersion(content, selectedPhotos) {
  const title = articleTitle(content.markdownText) || content.title || '';
  const markdown = articleBodyMarkdown(content.markdownText, title);
  const template = document.createElement('template');
  // The template stays inert. Only text and photo identifiers reach the dialog.
  template.innerHTML = parseNewsMarkdown(markdown);
  const root = template.content;
  root.querySelectorAll('script,style,iframe,object,svg,template').forEach(node => node.remove());
  const idFor = indexArticlePhotoReferences([...selectedPhotos, ...(content.photos || [])]);
  const photos = Array.from(root.querySelectorAll('img'), (image, index) => {
    const src = image.getAttribute('src') || '';
    const id = idFor(src);
    image.replaceWith(root.ownerDocument.createTextNode(`［配图 ${index + 1}］`));
    return { id, key: id ? `photo:${id}` : src, caption: image.getAttribute('alt') || '' };
  });
  root.querySelectorAll('br,li,tr,h1,h2,h3,h4,h5,h6,p,blockquote,pre').forEach(node => node.after('\n'));
  root.querySelectorAll('td,th').forEach(node => node.after('\t'));
  return { title, body: root.textContent.replace(/[^\S\n]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim(), photos };
}

function version(content, channel, selectedPhotos) {
  if (!isSocialChannel(channel)) return articleVersion(content, selectedPhotos);
  const note = socialNote(content, channel, selectedPhotos);
  const photos = note.photos.map(photo => {
    const id = getPhotoId(photo);
    return { id, key: `photo:${id}`, caption: photo.caption || photo.description || '' };
  });
  const { title, body, xhsPages } = note;
  if (!xhsPages) return { title, body, photos };
  // Only standalone placements participate in gallery photo comparisons.
  const originals = new Map(photos.map(photo => [photo.id, photo]));
  return { title, body, photos: xhsPages.map(page => {
    if (page.kind === 'photo') return originals.get(page.photoId) ||
      { id: page.photoId, key: `photo:${page.photoId}`, caption: '原图缺失' };
    if (page.kind === 'local') return { key: xhsPageKey(page), label: '本机图片' };
    return { key: xhsPageKey(page), label: '图卡', text: [page.title, page.body].filter(Boolean).join('\n') };
  }) };
}

function photoChanges(photos, other, generated) {
  const positions = new Map();
  other.forEach((photo, index) => {
    if (!positions.has(photo.key)) positions.set(photo.key, []);
    positions.get(photo.key).push(index);
  });
  const occurrences = new Map();
  return photos.map((photo, index) => {
    // Match repeated placements in order.
    const occurrence = occurrences.get(photo.key) || 0;
    occurrences.set(photo.key, occurrence + 1);
    const position = positions.get(photo.key)?.[occurrence];
    if (position === undefined) return generated ? '新增' : photo.label ? '采用后移除' : '移除';
    const changes = [];
    if (position !== index) changes.push(generated ? `原在第 ${position + 1} 张` : `生成稿列为第 ${position + 1} 张`);
    if (other[position].caption !== photo.caption) changes.push('图注有变');
    if (other[position].text !== photo.text) changes.push('图卡文字有变');
    return changes.join(' · ');
  });
}

function BodyComparison({ label, body, other }) {
  const counts = new Map();
  for (const paragraph of other.split(/(\n{2,})/)) {
    if (paragraph.trim()) counts.set(paragraph, (counts.get(paragraph) || 0) + 1);
  }
  return <div className="news-comparison-body" tabIndex={0} aria-label={`${label}正文`}>
    {body ? body.split(/(\n{2,})/).map((paragraph, index) => {
      const count = counts.get(paragraph) || 0;
      if (count) counts.set(paragraph, count - 1);
      return !count && paragraph.trim() ? <mark key={index}>{paragraph}</mark> : paragraph;
    }) : '无正文'}
  </div>;
}

function DraftVersion({ label, draft, content, other, generated }) {
  const references = Array.isArray(content.references) ? content.references : null;
  const changes = photoChanges(draft.photos, other.photos, generated);
  return <section className="news-comparison-version" aria-label={label}>
    <h3>{label}</h3>
    {content.sourceJobId ? <p>来源任务 #{content.sourceJobId}</p> : null}
    <h4>标题{draft.title !== other.title ? '（有变）' : ''}</h4>
    <p>{draft.title || '无独立标题'}</p>
    <h4>正文{draft.body !== other.body ? '（有变）' : ''}</h4>
    <BodyComparison label={label} body={draft.body} other={other.body} />
    <h4>配图（{draft.photos.length} 张）</h4>
    {draft.photos.length ? <ol>{draft.photos.map((photo, index) => <li key={index}>
      {photo.label || (photo.id ? `图库照片 #${photo.id}` : '文内图片')}
      {photo.caption ? ` · ${photo.caption}` : ''}
      {changes[index] ? <> · <strong>{changes[index]}</strong></> : null}
      {photo.text && <div className="news-comparison-card">{photo.text}</div>}
    </li>)}</ol> : <p>无配图</p>}
    <h4>已记录的参考出处</h4>
    {references?.length ? <ul>{references.filter(Boolean).map((item, index) => <li key={index}>
      {item.title}{item.revisionId ? ` · 版本 #${item.revisionId}` : ''}
    </li>)}</ul> : <p>{references ? '未引用库中文章' : '未记录参考文章'}</p>}
  </section>;
}

export default function NewsResultComparison({ current, generated, channel, selectedPhotos, onClose }) {
  const [before, after] = React.useMemo(() => [version(current, channel, selectedPhotos), version(generated, channel, selectedPhotos)],
    [current, generated, channel, selectedPhotos]);
  return <Modal visible title="对照生成稿" width={920} lockBackground onCancel={onClose}
    footer={<Button onClick={onClose}>关闭对照</Button>}>
    <div className="news-comparison-grid">
      <DraftVersion label="当前稿" draft={before} content={current} other={after} />
      <DraftVersion label="生成稿" draft={after} content={generated} other={before} generated />
    </div>
  </Modal>;
}
