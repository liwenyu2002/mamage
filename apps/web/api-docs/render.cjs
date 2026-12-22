const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const read = file => fs.readFileSync(path.resolve(__dirname, file), 'utf8');
const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const dataUri = (type, text) => `data:${type};base64,${Buffer.from(text).toString('base64')}`;
const icons = {
  book: 'M12 6C8 3 5 4 2 5v14c3-1 6-2 10 1 4-3 7-2 10-1V5c-3-1-6-2-10 1v14',
  settings: 'M4 7h6m4 0h6M4 17h9m4 0h3M10 5v4M17 15v4',
  status: 'M3 12h4l3-8 4 16 3-8h4',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  copy: 'M8 8h12v13H8zM4 16H3V3h12v1',
  moon: 'M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z',
  sun: 'M17 12a5 5 0 1 0-10 0 5 5 0 0 0 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  menu: 'M3 5h18M3 12h18M3 19h18',
};
const icon = name => `<svg class="icon i-${name}" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
const method = '<span class="method">GET</span>';
const titles = {
  getIdentity: '核对服务身份',
  listWorkspaces: '列出工作空间', listAlbums: '列出相册', getAlbum: '相册详情',
  listPhotos: '列出照片', searchPhotos: '搜索照片', getPhoto: '照片详情', downloadPhoto: '下载原图',
};
const hints = {
  workspaceId: '工作空间 ID，由工作空间列表返回。', albumId: '相册 ID。', photoId: '照片 ID。',
  limit: '每页 1 至 100 条，默认 50 条。',
};
const notes = {
  getIdentity: '检查服务身份与只读标记，不查询图库。使用 Keycloak 时，service_account_azp 应为自己的客户端 ID。使用静态服务密钥时该字段为 null。',
  listWorkspaces: '返回服务获授权的未归档工作空间。拥有全部空间权限时，列表会包含以后新增的空间。',
  listAlbums: '按 ID 升序返回当前空间可读取的相册，包括空相册。',
  getAlbum: '读取当前空间内一个相册的名称、活动日期和描述。要查看相册中的照片，请用相册 ID 查询照片列表。',
  listPhotos: '默认返回整个工作空间的照片。传入 albumId 可限定到一个相册。',
  searchPhotos: '按空格分词，每个词都要命中。相册名、描述和标签与照片标题、描述和标签可以分别命中不同的词。仅做文字匹配。',
  getPhoto: '返回照片信息以及下载路径。downloadPath 为 null 时没有可用原图。',
  downloadPhoto: '返回原图文件，单张最大 512 MiB。每次下载都会重新核对读取权限，保存时请使用二进制模式。',
};

function highlight(code) {
  return escape(code).replace(/"[^"\n]*"|'[^'\n]*'|\b(?:null|true|false|\d+|curl|import|with|as|from)\b/g,
    (word, index, text) => {
      const color = text[index + word.length] === ':' ? 'key' : /^['"]/.test(word) ? 'string' : 'literal';
      return `<span class="${color}">${word.replaceAll('/', '/<wbr>')}</span>`;
    });
}

function examples(endpoint, response, query, binary) {
  const url = endpoint.replace('{workspaceId}', '12').replace('{albumId}', '85').replace('{photoId}', '178');
  const curl = [
    'curl --fail --silent --show-error',
    '  -H "Authorization: Bearer $MAMAGE_API_KEY"',
    ...(query ? ['  -G --data-urlencode "' + Object.entries(query)[0].join('=') + '"'] : []),
    '  "$MAMAGE_ORIGIN' + url + '"',
    ...(binary ? ['  -o photo-178.jpg'] : []),
  ].join(' \\\n');
  const python = `import os
from urllib.request import Request, urlopen${binary ? '\nimport shutil' : '\nimport json'}${query ? '\nfrom urllib.parse import urlencode' : ''}

url = os.environ["MAMAGE_ORIGIN"] + "${url}"${query ? '\nurl += "?" + urlencode(' + JSON.stringify(query) + ')' : ''}
key = os.environ["MAMAGE_API_KEY"]
req = Request(url)
req.add_unredirected_header(
    "Authorization", "Bearer " + key
)
with urlopen(req, timeout=45) as res:
    ${binary ? 'with open("photo-178.jpg", "xb") as out:\n        shutil.copyfileobj(res, out)' : 'print(json.load(res))'}`;
  const copy = '<button class="copy" aria-label="复制示例">' + icon('copy') + '<span>复制</span></button>';
  return `<aside class="examples" aria-label="调用示例">
    <div class="sample"><div class="bar"><button data-lang="curl" aria-pressed="true">cURL</button><button data-lang="python" aria-pressed="false">Python</button>${copy}</div>
    <pre data-code="curl"><code>${highlight(curl)}</code></pre>
    <pre data-code="python" hidden><code>${highlight(python)}</code></pre></div>
    <div class="sample"><div class="bar">响应示例 <span class="ok">200 OK</span>${copy}</div>
    <pre><code>${highlight(binary ? 'Content-Type: image/jpeg\nContent-Disposition: attachment; filename="photo-178.jpg"' : JSON.stringify(response, null, 2))}</code></pre></div>
  </aside>`;
}

function parameters(params) {
  if (!params.length) return '';
  return `<h2>请求参数</h2><dl>${params.map(p => `<div><dt><code>${escape(p.name)}</code>
      <small>${p.in === 'path' ? '路径' : '查询'} · ${p.required ? '必填' : '可选'}</small></dt>
      <dd>${escape(p.description || hints[p.name])}${p.name === 'q' ? '最多 100 个字符。' : ''}</dd></div>`).join('')}</dl>`;
}

const intro = `<div class="steps">
  <section><h2>配置服务凭据</h2><p>向管理员提供出口 IP 和所需工作空间，在后端配置以下变量。</p>
    <p><code>MAMAGE_ORIGIN</code> 校内 HTTPS 根地址，去掉末尾的 /。<br><code>MAMAGE_API_KEY</code> 示例中使用的短期访问令牌或独立服务密钥。</p></section>
  <section><h2>发送第一个请求</h2><p>先<a href="#getIdentity">核对服务身份</a>，再获取<a href="#listWorkspaces">工作空间列表</a>。使用 Keycloak 时请先查看<a href="#rules">认证说明</a>。</p></section>
  <section><h2>查询照片并下载</h2><p>将空间 <code>id</code> 填入 <code>workspaceId</code>，即可<a href="#listAlbums">查看相册</a>或<a href="#searchPhotos">搜索照片</a>。用照片 ID <a href="#downloadPhoto">下载原图</a>。</p></section>
</div>`;

function rules(prefix) {
  return `<h2>认证与地址</h2><p>使用管理员提供的 HTTPS 根地址，拼接各接口展示的完整路径。接口只支持 GET，所有请求都需要以下认证头，来源 IP 也必须在授权范围内。</p>
  <pre class="line">Authorization: Bearer &lt;访问令牌或服务密钥&gt;</pre>
  <p>使用 Keycloak 时，先登记客户端 ID 和服务账号的 sub。后端用自己的客户端凭据通过 <code>client_credentials</code> 获取 <code>access_token</code>，默认要求受众包含 <code>mamage-library</code>。仅经单独登记的服务账号可从固定校内出口使用默认 <code>account</code> 受众。令牌到期前重新获取。请勿向图库发送客户端密钥或用户登录令牌。</p>
  <p>统一路径前缀为 <code>${escape(prefix)}</code>。示例中的 ID 均为演示值。</p>
  <h2>数据范围</h2><p>服务可以获准读取指定空间或全部工作空间。每次查询相册或照片时指定一个空间。仅提供空间自有内容，排除私有相册、跨组共享副本、视频及限制外发或需要脱敏的照片。照片描述和标签经过筛选。</p>
  <h2>分页</h2><p>列表按 ID 升序排列，默认每页 50 条，最多 100 条。第一页省略 <code>after</code>。下一页保持原筛选条件，将上页的 <code>nextCursor</code> 传给 <code>after</code>，直到游标为 <code>null</code>。</p>
  <h2>请求频率</h2><p>每个服务共享每分钟 120 次的额度。遇到 HTTP 429 时，按响应头 <code>Retry-After</code> 指定的秒数等待后再试。</p>`;
}

const errors = [
  [400, '请求参数错误', '核对 ID、分页范围和关键词。'],
  [401, '认证失败', '确认校内出口 IP 和服务凭据。使用 Keycloak 时核对令牌有效期、受众及服务账号。'],
  [403, '网关拒绝访问', '核对内网入口、来源地址及请求方法。'],
  [404, '资源不可用', '确认服务已开通，资源存在且属于授权空间。'],
  [405, '方法错误', '所有接口只接受 GET。'],
  [429, '请求过多', '按 Retry-After 指定的秒数等待。'],
  [502, '原图暂不可用', '丢弃未完成的文件，稍后重新下载。'],
  [503, '服务暂不可用', '延长重试间隔，连续失败时联系管理员。'],
].map(([status, title, detail]) => `<div><dt><code>${status}</code> ${title}</dt><dd>${detail}</dd></div>`).join('');

function renderApiDocs(script) {
  const source = read('../../../docs/integrations/library/openapi.yaml');
  const spec = yaml.load(source);
  const prefix = new URL(spec.servers[0].url).pathname;
  const resolve = value => value.$ref ? value.$ref.slice(2).split('/').reduce((node, key) => node[key], spec) : value;
  const album = { id: 85, name: '社团活动', eventDate: '2026-09-14', description: '校园社团开放日' };
  const photo = { id: 178, albumId: album.id, albumName: album.name, title: '社团合影', description: null,
    tags: ['合影'], captureDate: album.eventDate, downloadPath: prefix + '/workspaces/12/photos/178/download' };
  const responses = {
    getIdentity: { name:'svc:newsdesk', is_service_account:true, service_account_azp:'newsdesk', readOnly:true, isAdmin:false },
    listWorkspaces: { workspaces: [{ id: 12, name: '校园影像', organizationId: 2, organizationName: '示例学院' }], nextCursor: null },
    listAlbums: { albums: [album], nextCursor: null }, getAlbum: album,
    listPhotos: { photos: [photo], nextCursor: null }, getPhoto: photo,
  };
  responses.searchPhotos = responses.listPhotos;
  const entries = Object.entries(spec.paths).map(([route, { get }]) => {
    const id = get.operationId;
    const params = get.parameters.map(resolve);
    const binary = id === 'downloadPhoto';
    if (!titles[id] || (!binary && !responses[id])) throw new Error('Missing API reference example for ' + id);
    const query = id === 'searchPhotos' ? { q: params.find(p => p.name === 'q').example } : id === 'listPhotos' ? { albumId: 85 } : null;
    const endpoint = prefix + route;
    const result = resolve(get.responses['200']);
    const schema = !binary && resolve(result.content['application/json'].schema);
    const fields = binary ? result.description : Object.entries(schema.properties).map(([key, prop]) =>
      `<code>${escape(key)}</code> <small>${resolve(prop).type}${resolve(prop).nullable ? ' · 可空' : ''}</small>`).join('　');
    return { id, title: titles[id], summary: notes[id],
      body: `<div class="line">${method}<code>${escape(endpoint).replaceAll('/', '/<wbr>')}</code></div>${parameters(params)}
        <h2>返回内容</h2><p class="fields">${fields}</p>`,
      sample: examples(endpoint, responses[id], query, binary) };
  });
  const pages = [
    { id: 'start', title: '快速开始', icon: 'book', summary: '校内服务可查询相册、搜索照片和下载原图。', body: intro,
      sample: entries.find(e => e.id === 'getIdentity').sample },
    ...entries,
    { id: 'rules', title: '调用规则', icon: 'settings', body: rules(prefix) },
    { id: 'errors', title: '状态码', icon: 'status', summary: '成功的请求返回 HTTP 200。以下是常见错误及处理方式。', body: `<dl class="errors">${errors}</dl>` },
  ];
  const logo = dataUri('image/svg+xml', read('../public/favicon.svg'));
  const menu = pages.map(p => `${p.id === 'getIdentity' ? '<h2>接口参考</h2>' : p.id === 'rules' ? '<h2>通用说明</h2>' : ''}
    <a href="#${p.id}">${p.icon ? icon(p.icon) : method}${p.title}</a>`).join('');
  const articles = pages.map((p, i) => {
    const next = pages[i + 1] || pages[0];
    return `<article data-id="${p.id}" ${i ? 'hidden' : ''}>
      <div class="text${p.sample ? '' : ' wide'}"><h1 tabindex="-1">${p.title}</h1>${p.summary ? `<p class="lead">${p.summary}</p>` : ''}${p.body}</div>
      ${p.sample || ''}
      <footer><a href="#${next.id}">${next.title}${icon('arrow')}</a></footer></article>`;
  }).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>MaMage · 图库 API</title>
<link rel="icon" href="${logo}"><style>${read('page.css')}</style></head>
<body>
<header><div class="wrap">
  <button class="toggle" aria-label="接口目录" aria-controls="menu" aria-expanded="false">${icon('menu')}</button>
  <a href="#start" class="brand"><img src="${logo}" alt="" width="34" height="34">MaMage</a>
  <span class="title">图库 API</span><small class="version">v${escape(spec.info.version)}</small>
  <a class="download" aria-label="下载 OpenAPI" download="mamage-library-v1.yaml" href="${dataUri('application/yaml', source)}">${icon('download')}<span>下载 OpenAPI</span></a>
  <button class="theme" aria-label="切换深浅色">${icon('moon')}${icon('sun')}</button>
</div></header>
<div class="wrap layout"><nav id="menu" aria-label="文档目录">${menu}</nav><main>${articles}</main></div>
${script}</body></html>`;
}

// The campus site allows same-origin scripts. Only the offline export is self-contained.
module.exports = function apiDocAssets() {
  const script = read('page.js');
  const digest = require('node:crypto').createHash('sha256').update(script).digest('hex').slice(0, 20);
  const filename = `bundle.library-docs.${digest}.js`;
  const html = renderApiDocs(`<script src="/${filename}"></script>`);
  return { filename, script, html };
};
if (require.main === module) process.stdout.write(renderApiDocs(`<script>${read('page.js')}</script>`));
