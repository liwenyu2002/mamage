import createDOMPurify from 'dompurify';
import { guardStyles } from '../utils/articlePurifier';

// Only the imported-layout renderer needs the SVG/SMIL exceptions. Opening
// a WeChat layout must not change the sanitizer used by the Markdown editor.
const DOMPurify = typeof window === 'undefined' ? null : guardStyles(createDOMPurify(window));
export { DOMPurify as layoutPurifier };

// SVG SMIL 动画标签/属性白名单。DOMPurify 默认 SVG 白名单**不含** <animate>/<set>——因为它们能经
// attributeName="href" + to="javascript:…" 在运行时改写祖先 <a> 的 href 构成 XSS，故默认整标签剥除。
// 但这正是"整文复现里可点击 SVG（如调色盘点色块局部上色）被排版器吃掉交互"的根因：begin="click" 的
// <animate>/<set> 全被清洗掉，热区 rect 变成死矩形。这里显式放行这些标签+SMIL 属性，同时用下方
// uponSanitizeElement 钩子专门堵住 animate/set 改写 href 这一条已知向量（其余属性名的动画无脚本执行面）。
export const SVG_SMIL_TAGS = ['animate', 'animatetransform', 'animatemotion', 'animatecolor', 'set', 'mpath'];
// <foreignObject> 在 SVG 里桥接 HTML，是 DOMPurify 默认封杀的 mutation-XSS 高危标签；但「整文复现」里
// 点击上色（Color Walk 那类）的彩色层就嵌在 <g><foreignObject><svg 背景图> 内，不放行就永远上不了色。
// 定向窄口子：只放行标签本身，其内容仍受全局 FORBID_TAGS（script/style/iframe/object/embed/…）与
// ADD_ATTR 白名单递归约束；再用下方钩子把 foreignObject 自身的属性收窄到只剩几何属性，压小 mXSS 面。
export const SVG_FOREIGN_TAGS = ['foreignobject'];
export const SVG_SMIL_ATTRS = [
  'attributename', 'attributetype', 'begin', 'end', 'dur', 'from', 'to', 'by', 'values',
  'keytimes', 'keysplines', 'calcmode', 'repeatcount', 'repeatdur', 'restart',
  'additive', 'accumulate', 'fill', 'min', 'max', 'href', 'xlink:href', 'pointer-events',
  // <animateTransform type="translate|scale|rotate|…"> 的 type：区分变换种类，缺了横滑轮播等位移动画失效
  'type',
  // <animateMotion> 路径运动（另一种轮播/位移做法）的声明式属性
  'path', 'keypoints', 'rotate', 'origin',
];
// ★ 通用逆向：SVG 全量标准标签（动画/滤镜/渐变/文字/裁剪/foreignObject…有限固定集合），全部放行。
// 配合下方 uponSanitizeAttribute 钩子（svg 命名空间元素保留一切属性、只挡 on*/伪协议），
// 任何秀米/135/自研的 SVG 特效都整树保真，不再逐属性打补丁。foreignObject 内的 HTML 仍按 HTML 规则清洗。
export const SVG_ALL_TAGS = [
  'svg', 'g', 'defs', 'symbol', 'use', 'switch', 'a', 'view', 'desc', 'title', 'metadata',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath', 'tref', 'altglyph', 'altglyphdef', 'altglyphitem', 'glyph', 'glyphref',
  'image', 'marker', 'mask', 'clippath', 'pattern', 'lineargradient', 'radialgradient', 'stop',
  'filter', 'feblend', 'fecolormatrix', 'fecomponenttransfer', 'fecomposite', 'feconvolvematrix',
  'fediffuselighting', 'fedisplacementmap', 'fedistantlight', 'fedropshadow', 'feflood',
  'fefunca', 'fefuncb', 'fefuncg', 'fefuncr', 'fegaussianblur', 'feimage', 'femerge', 'femergenode',
  'femorphology', 'feoffset', 'fepointlight', 'fespecularlighting', 'fespotlight', 'fetile', 'feturbulence',
  'foreignobject', 'animate', 'animatetransform', 'animatemotion', 'animatecolor', 'set', 'mpath',
];
if (DOMPurify && typeof DOMPurify.addHook === 'function' && !DOMPurify.__mamageSmilHook) {
  DOMPurify.__mamageSmilHook = true;
  const SMIL = new Set(['animate', 'set', 'animatetransform', 'animatemotion', 'animatecolor']);
  // 堵住 <animate>/<set attributeName="href"> 运行时改写祖先 <a> 的 href 为 javascript: 的 XSS 向量。
  // DOMPurify 3.x 禁止在钩子里手动 removeChild（会破坏其树遍历完整性并抛错），故这里不摘节点，
  // 只抽掉 attributeName/to/from/by/values —— 没有 attributeName 的 SMIL 动画不指向任何属性、彻底失效，
  // 既消除脚本执行面，又不影响 Color Walk 那类 attributeName="x"/"visibility" 的合法动画。
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!node || !node.tagName || !node.getAttribute) return;
    if (!SMIL.has(node.tagName.toLowerCase())) return;
    const an = String(node.getAttribute('attributeName') || node.getAttribute('attributename') || '').trim().toLowerCase();
    const vals = ['to', 'from', 'by', 'values'].map((a) => node.getAttribute(a) || '').join(' ');
    if (an === 'href' || an === 'xlink:href' || /(javascript|vbscript|data:text\/html)\s*:/i.test(vals)) {
      ['attributeName', 'attributename', 'to', 'from', 'by', 'values'].forEach((a) => node.removeAttribute(a));
    }
  });
}
if (DOMPurify && typeof DOMPurify.addHook === 'function' && !DOMPurify.__mamageForeignHook) {
  DOMPurify.__mamageForeignHook = true;
  // foreignObject 只保留几何属性(x/y/width/height)，其余属性一律剥掉——收窄命名空间桥接可携带的向量；
  // 其子树内容已由全局标签/属性白名单递归清洗(script/style/on*/iframe 等照旧禁)。
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!node || !node.tagName || node.tagName.toLowerCase() !== 'foreignobject' || !node.attributes) return;
    Array.from(node.attributes).forEach((a) => {
      if (!/^(x|y|width|height)$/i.test(a.name)) node.removeAttribute(a.name);
    });
  });
}
if (DOMPurify && typeof DOMPurify.addHook === 'function' && !DOMPurify.__mamageSvgAttrHook) {
  DOMPurify.__mamageSvgAttrHook = true;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // ★ 通用逆向核心：对 SVG 命名空间的元素，强制保留 DOMPurify 默认会剥掉的任意属性（type/font-size/
  // enable-background/自定义 data-*/滤镜参数…），只挡两类真正的注入面：on* 事件、以及 URL 类属性里的
  // js/vbscript 伪协议。foreignObject 内的 HTML 元素不是 svg 命名空间 → 不放宽，仍走 DOMPurify 默认 HTML 清洗。
  DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (!node || node.namespaceURI !== SVG_NS) return;
    const name = String(data.attrName || '').toLowerCase();
    if (/^on/.test(name)) return; // 事件处理器：不放行
    if (/^(href|xlink:href|src)$/.test(name) && /(javascript|vbscript|data:text\/html)\s*:/i.test(data.attrValue || '')) return;
    data.forceKeepAttr = true;
  });
}

export function sanitizeWechatHtml(html, asFragment = false) {
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'input', 'form'],
    // 放行 SVG SMIL 动画标签 + foreignObject，保住整文复现里可点击 SVG 的交互与彩色层（见各常量注释）
    ADD_TAGS: SVG_ALL_TAGS,
    // referrerpolicy 是整文导入的 mmbiz 图片防盗链通行证（no-referrer），导出时必须保留
    ADD_ATTR: ['style', 'referrerpolicy', ...SVG_SMIL_ATTRS],
    RETURN_DOM_FRAGMENT: asFragment,
  });
}

// sanitizeRawHtml：raw 块（整文导入）富 HTML 清洗
// ---------------------------------------------------------------------------

// raw 块要保留原文全部内联样式与结构标签，不能走 sanitizeParaHtml 的四标签白名单（会剥掉排版），
// 只禁"可执行/可外联"类标签；on* 事件属性由 DOMPurify 默认剥除
const RAW_FORBID_TAGS = ['script', 'style', 'iframe', 'link', 'meta', 'base', 'form', 'input', 'button', 'object', 'embed', 'video', 'audio'];

// The SVG allowlist and hooks preserve imported interactive slides.
const rawBlockPolicy = {
  FORBID_TAGS: RAW_FORBID_TAGS,
  ADD_TAGS: SVG_ALL_TAGS,
  ADD_ATTR: ['style', 'referrerpolicy', ...SVG_SMIL_ATTRS],
};

export function rawBlockPreview(html) {
  return DOMPurify.sanitize(html || '', { ...rawBlockPolicy, RETURN_DOM_FRAGMENT: true });
}

/**
 * raw 块内容清洗：服务端导入接口已洗过一遍，这里是画布 contenteditable 编辑提交与草稿回读的
 * 客户端防线。浏览器环境走 DOMPurify；Node 自测环境（无 window，DOMPurify 不可用）退回正则
 * 剥 script/style/iframe 与 on* 属性——与 docToHtmlRaw/docToHtml 的双轨约定一致，
 * 正式对外路径永远在浏览器里执行。
 * @param {string} html
 * @returns {string}
 */
export function sanitizeRawHtml(html) {
  const input = String(html == null ? '' : html);
  if (typeof window !== 'undefined' && DOMPurify && DOMPurify.isSupported) {
    return DOMPurify.sanitize(input, rawBlockPolicy);
  }
  let out = input;
  out = out.replace(/<(script|style|iframe)\b[\s\S]*?<\/\1\s*>/gi, '');
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '');
  out = out.replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '');
  out = out.replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, '');
  return out;
}
