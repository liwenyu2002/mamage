// Preserve the editor's full-article layout, but never let the reader load
// resources directly. All images must match the ordered, validated archive.
const { hash } = require('./wechat_monitor_content');
const { wechatImageUrl } = require('./activity_article_photos');

const tags = new Set(('section div p span br hr strong b i em u s small sub sup mark font a ' +
  'h1 h2 h3 h4 h5 h6 blockquote pre code ul ol li table thead tbody tr th td figure figcaption img ' +
  'svg g path rect circle ellipse line polyline polygon text tspan foreignObject animateTransform').split(' '));
const geometry = new Set(('width height colspan rowspan viewBox preserveAspectRatio x y x1 y1 x2 y2 d cx cy ' +
  'r rx ry points fill stroke stroke-width opacity transform').split(' '));
const animation = new Set(('dur values from to by begin end keyTimes keySplines calcMode repeatCount restart').split(' '));
const properties = new Set(('display box-sizing overflow overflow-x overflow-y width height min-width max-width min-height max-height ' +
  'line-height letter-spacing word-spacing white-space word-break overflow-wrap vertical-align text-align text-indent ' +
  'text-decoration text-shadow text-transform font font-size font-weight font-style font-family color background-color ' +
  'background-position background-size background-repeat background-attachment opacity border-radius box-shadow ' +
  'border-top-left-radius border-top-right-radius border-bottom-left-radius border-bottom-right-radius ' +
  'flex flex-basis flex-grow flex-shrink flex-direction flex-wrap flex-flow align-items align-self justify-content gap ' +
  'aspect-ratio grid-template-columns grid-template-rows grid-column-start grid-row-start float ' +
  'transform transform-origin -webkit-transform fill fill-rule stroke stroke-width object-fit').split(' '));
const edges = /^(?:margin|padding|border)(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?$/;
const functions = /^(?:rgba?|hsla?|(?:linear|radial)-gradient|calc|min|max|clamp|matrix|translate|scale|rotate|skew)(?:[xyz]|3d)?$/i;

function presentation(style) {
  const result = [];
  for (const pair of style.split(';')) {
    const colon = pair.indexOf(':');
    if (colon < 1) continue;
    const name = pair.slice(0, colon).trim().toLowerCase();
    const value = pair.slice(colon + 1).trim();
    const gradient = name === 'background-image' && /^(?:linear|radial)-gradient\(/i.test(value);
    if (!(properties.has(name) || edges.test(name) || gradient) || !value || value.length > 1024 ||
        /[\\@{}:<>]|\/\*/.test(value)) continue;
    // Explicit function allowlist excludes resource loads, CSS escapes and variables.
    if ([...value.matchAll(/([^\s(),]+)\s*\(/g)].some(m => !functions.test(m[1]))) continue;
    result.push(name + ': ' + value);
  }
  return result.join('; ');
}

function wechatLayout($, root, blocks) {
  if (!blocks.some(b => b.text) || !root.find('[style]').length) return;
  const images = blocks.filter(b => b.type === 'image');
  let index = 0;
  function key(src) {
    try {
      const url = wechatImageUrl(src);
      if (images[index]?.url === url) { index++; return hash(url); }
    } catch { /* fall back to the ordered blocks */ }
  }
  // Serialize only presentation attributes. In particular SMIL must not be
  // able to change a URL or any attribute other than a geometric transform.
  for (const node of root.find('*').toArray()) {
    const { name, attribs: attrs } = node;
    if (!tags.has(name)) return;
    const safe = Object.create(null);
    const style = presentation(attrs.style || '');
    if (style) safe.style = style;
    for (const [k, v] of Object.entries(attrs)) {
      if (geometry.has(k) && /^[a-z0-9.,%#\s+-]+$/i.test(v)) safe[k] = v;
    }
    if (name === 'animateTransform') {
      if (attrs.attributeName !== 'transform' || !/^(?:translate|scale|rotate|skewX|skewY)$/.test(attrs.type)) return;
      safe.attributeName = 'transform';
      safe.type = attrs.type;
      for (const [k, v] of Object.entries(attrs)) {
        if (animation.has(k) && /^[a-z0-9.,;\s+-]+$/i.test(v)) safe[k] = v;
      }
    }
    const bg = (attrs.style || '').match(/background(?:-image)?\s*:[^;]*?url\(\s*['"]?([^)'"]+)/i);
    if (name === 'img') {
      const id = key(attrs['data-src'] || attrs.src);
      if (!id) return;
      safe['data-article-image'] = id;
      if (attrs.alt) safe.alt = attrs.alt.slice(0, 256);
    } else if (bg) {
      const id = key(bg[1]);
      if (!id || !['svg', 'section'].includes(name)) return;
      safe['data-article-bg'] = id;
    }
    node.attribs = safe;
  }
  if (index !== images.length) return;
  root.find('*').addBack().contents().filter((_, node) => node.type === 'comment').remove();
  const result = root.html();
  if (Buffer.byteLength(result) <= 2 * 1024 * 1024) return result;
}

module.exports = { wechatLayout };
