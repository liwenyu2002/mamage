import { changeArticleBlock } from '../utils/newsArticle';

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const containers = new Set(['div', 'section', 'article', 'main', 'header', 'footer', 'center', 'figure']);
const presentational = new Set(['span', 'font', 'small', 'big', 'u', 's', 'del', 'mark', 'sub', 'sup', 'label', 'time']);
const lines = new Set(['p', 'figcaption', 'summary']);
const unsupported = {
  svg: 'SVG 图形或交互', table: '表格', video: '视频', audio: '音频', iframe: '嵌入内容',
  object: '嵌入内容', embed: '嵌入内容', script: '脚本', style: '样式表', form: '表单',
};

const escapeText = text => text.replace(/([\\`*_[\]~#!|])/g, '\\$1')
  .replace(/^([+-]|\d+[.)])(?=\s)/gm, marker => marker.replace(/[+.()-]/, '\\$&'))
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function semanticUrl(value, image = false) {
  const url = String(value || '').trim();
  if (/[\\\r\n\t]/.test(url)) return '';
  const relative = url.startsWith('/') && !url.startsWith('//');
  if (relative || (!image && /^(?:mailto:|tel:|[#?])/i.test(url))) return url.replace(/[<>\s]/g, encodeURIComponent);
  if (!/^https?:\/\//i.test(url)) return '';
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? '' : url.replace(/[<>\s]/g, encodeURIComponent);
  } catch { return ''; }
}

function labelLink(content, href) {
  return href ? content.replace(/^(\s*)(\S[\s\S]*?)(\s*)$/, (_, before, label, after) =>
    `${before}[${label}](<${href}>)${after}`) : content;
}

function rawMarkdown(html, picture, skip) {
  const template = document.createElement('template');
  template.innerHTML = html || '';
  const children = (node, href) => [...node.childNodes].map(child => convert(child, href)).join('');
  const paragraph = value => value.trim() ? '\n\n' + value.trim() + '\n\n' : '';
  function convert(node, href) {
    if (node.nodeType === 3) {
      const text = node.textContent.replace(/\s+/g, ' ');
      return escapeText(text);
    }
    if (node.nodeType !== 1) return '';
    const tag = node.localName;
    if (node.namespaceURI !== HTML_NAMESPACE || Object.hasOwn(unsupported, tag)) {
      skip(unsupported[tag] || '嵌入图形');
      return '';
    }
    if (/background(?:-image)?\s*:[^;]*url\(/i.test(node.getAttribute('style') || '')) skip('背景图');
    if (tag === 'img') {
      const figure = node.closest('figure');
      const caption = figure?.querySelectorAll('img').length === 1
        ? figure.querySelector('figcaption')?.textContent.trim() : '';
      const src = semanticUrl(node.getAttribute('src'), true);
      if (!src) {
        skip('没有可转出地址的图片');
        return paragraph(escapeText(caption || ''));
      }
      const altText = node.getAttribute('alt') || '';
      const markdown = picture({ src, caption: caption || altText, altText, linkHref: href }, true);
      return paragraph(markdown || escapeText(caption || ''));
    }
    if (tag === 'a') {
      const link = semanticUrl(node.getAttribute('href'));
      if (!link && node.getAttribute('href')) skip('不安全或不可移植的链接');
      if (node.querySelector('img')) {
        // Keep both the link on its image and any separate visible label.
        return [...node.childNodes].map(child => {
          if (child.localName === 'img' || child.querySelector?.('img')) return convert(child, link);
          return labelLink(convert(child, link), link);
        }).join('');
      }
      return labelLink(children(node), link);
    }
    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n\n---\n\n';
    if (tag === 'figcaption' && node.parentElement?.querySelectorAll('img').length === 1) return '';
    if (lines.has(tag) || containers.has(tag)) return paragraph(children(node, href));
    if (presentational.has(tag)) return children(node, href);
    if (/^h[1-6]$/.test(tag)) return paragraph('#'.repeat(Number(tag[1])) + ' ' + children(node, href).trim());
    if (tag === 'blockquote') return paragraph(children(node, href).trim().split('\n').map(line => '> ' + line).join('\n'));
    if (tag === 'strong' || tag === 'b' || tag === 'em' || tag === 'i') {
      const content = children(node, href);
      return content.includes('\n') ? content : content.replace(/^(\s*)(\S[\s\S]*?)(\s*)$/, (_, before, text, after) => {
        const marker = tag === 'strong' || tag === 'b' ? '**' : '*';
        return before + marker + text + marker + after;
      });
    }
    if (tag === 'ul' || tag === 'ol') return paragraph([...node.children].map((item, i) => {
      const bullet = tag === 'ul' ? '- ' : `${i + 1}. `;
      return bullet + children(item, href).trim().replace(/\n/g, '\n   ');
    }).join('\n'));
    skip('未支持的内容');
    return '';
  }
  return children(template.content).replace(/\n{3,}/g, '\n\n').trim();
}

export function semanticLayoutExport(doc, formatPhoto) {
  const omissions = [];
  const markdown = doc.map((block, index) => {
    if (!block) return '';
    const reasons = new Set();
    const skip = reason => reasons.add(reason);
    const linked = (markup, href) => markup && href
      ? markup.replace(/(^|\n)(!\[[\s\S]*)$/, (_, prefix, image) => `${prefix}[${image}](<${href}>)`) : markup;
    const photo = (value, imported) => {
      const href = semanticUrl(value.linkHref);
      if (!href && value.linkHref) skip('不安全或不可移植的链接');
      const markup = formatPhoto ? formatPhoto(value, { index, imported, skip }) : (() => {
        const src = semanticUrl(value.src, true);
        if (!src) { skip('没有可转出地址的图片'); return ''; }
        return changeArticleBlock({ type: 'image', href: src }, value.caption || '').raw;
      })();
      return linked(markup, href);
    };
    let text;
    if (block.kind === 'raw') text = rawMarkdown(block.html, photo, skip);
    else if (block.type === 'imageCard') {
      if (formatPhoto && /^brand-[a-f0-9]{16}(?:-\d+)?$/.test(block.uid)) {
        skip('固定装饰图');
        text = '';
      } else {
        if (block.galleryTemplate) skip('原版组图交互');
        if (!formatPhoto && block.imgStyle?.aspect) skip('图片显示裁切样式');
        text = photo(block, false);
      }
    } else if (block.type === 'divider') text = '---';
    else {
      text = block.html != null ? rawMarkdown(block.html, photo, skip)
        : escapeText(String(block.content || '').replace(/<br\s*\/?>/gi, '\n')).trim();
      const level = block.headingLevel || ({ h2: 2, h3: 3 })[block.type];
      if (text && [1, 2, 3].includes(level)) text = '#'.repeat(level) + ' ' + text.replace(/\n+/g, ' ');
      if (text && block.type === 'quote') text = text.split('\n').map(line => '> ' + line).join('\n');
    }
    if (reasons.size) omissions.push({ block: index + 1, reasons: [...reasons] });
    return text;
  }).filter(Boolean).join('\n\n');
  return { markdown, omissions };
}

export function describeLayoutOmissions(omissions) {
  const groups = new Map();
  for (const { block, reasons } of omissions) for (const reason of reasons) {
    if (!groups.has(reason)) groups.set(reason, []);
    groups.get(reason).push(block);
  }
  return [...groups].map(([reason, blocks]) => {
    const sample = blocks.slice(0, 8);
    return `第 ${sample.join('、')} 块${blocks.length > sample.length ? `等 ${blocks.length} 块` : ''}：${reason}`;
  });
}
