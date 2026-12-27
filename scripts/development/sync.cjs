// Only explicit snapshot commands may contact production. Never loaded by the dev server.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { parseArgs } = require('node:util');
const { home, init, version, serverRequire } = require('./paths.cjs');
const exportWorkspace = require('./export.cjs');

function options(args) {
  const { values } = parseArgs({ args, options: Object.fromEntries(
    ['user', 'unit', 'album', 'article'].map(k => [k, { type: 'string' }])) });
  for (const n of [values.user, values.unit, ...Object.values(values)]) {
    if (!/^[1-9]\d{0,9}$/.test(n)) throw Error('需要指定 --user 和 --unit，参数均为正整数');
  }
  if (values.article && !values.album) throw Error('指定文章时请同时指定相册');
  return { userId: +values.user, unitId: +values.unit, projectId: +values.album || null, articleId: +values.article || null };
}

async function cacheArticle(snapshot, article) {
  const { download } = serverRequire('./lib/activity_article_photos');
  const { wechatContent } = serverRequire('./lib/activity_article_content');
  article.reading = wechatContent(article);
  if (!article.reading?.blocks.length) throw Error('无法识别文章快照');
  delete article.blocks;
  article.urls = [...new Set(article.reading.blocks.filter(b => b.type === 'image').map(b => b.url))];
  const dir = path.join(snapshot, 'article');
  fs.mkdirSync(dir);
  for (const [i, url] of article.urls.entries()) {
    const bytes = await download(url, AbortSignal.timeout(15000));
    fs.writeFileSync(path.join(dir, String(i)), bytes);
  }
  console.log('已缓存文章配图', article.urls.length);
}

async function receive(lines, finished, base = home) {
  const id = new Date().toISOString().replace(/\D/g, '');
  const { snapshot } = version(id, base);
  const media = path.join(snapshot, 'media');
  fs.mkdirSync(path.dirname(snapshot), { recursive: true });
  fs.mkdirSync(snapshot);
  try {
    fs.mkdirSync(media);
    let data, bytes = 0, end, failed = 0;
    const ids = new Set(), seen = new Set();
    for await (const line of lines) {
      if (!line.startsWith('snapshot ')) continue;
      const row = JSON.parse(line.slice(9));
      if (end) throw Error('Unexpected trailing record');
      switch (row.kind) {
        case 'catalog':
          if (data) throw Error('Duplicate catalog');
          data = { ...row, photos: [] };
          console.log('相册', data.projects.length, '媒体', data.total);
          break;
        case 'photo':
          if (!Number.isSafeInteger(row.photo.id) || ids.has(row.photo.id)) throw Error('Invalid photo ID');
          ids.add(row.photo.id);
          data.photos.push(row.photo);
          break;
        case 'thumb':
        case 'missing': {
          if (!ids.has(row.id) || seen.has(row.id)) throw Error('Invalid media reference');
          seen.add(row.id);
          if (row.kind === 'missing') { failed++; break; }
          const jpg = Buffer.from(row.data, 'base64');
          bytes += jpg.length;
          if (bytes > 1.5 * 1024 ** 3 || jpg.readUInt16BE() !== 0xffd8) throw Error('Invalid or oversized snapshot');
          fs.writeFileSync(path.join(media, row.id + '.jpg'), jpg);
          if (seen.size % 1000 === 0) console.log('缩略图', seen.size, '/', data.total);
          break;
        }
        case 'end': end = row; break;
        default: throw Error('Unknown record');
      }
    }
    if (await finished !== 0 || !end || seen.size !== end.count || data.photos.length !== data.total ||
        failed > Math.floor(seen.size * 0.02)) throw Error('Incomplete snapshot');
    if (data.article) await cacheArticle(snapshot, data.article);
    for (const photo of data.photos) {
      if (!fs.existsSync(path.join(media, photo.id + '.jpg'))) photo.missing = true;
    }
    fs.writeFileSync(path.join(snapshot, 'catalog.json'), JSON.stringify(data));
    const temp = path.join(base, '.current-' + id);
    fs.writeFileSync(temp, id);
    fs.renameSync(temp, path.join(base, 'current'));
    console.log('新副本', id, '缺少缩略图', data.total - seen.size + failed, '下次启动时生效。');
    return id;
  } catch (error) {
    fs.rmSync(snapshot, { recursive: true, force: true });
    throw error;
  }
}

async function sync(args) {
  const config = options(args);
  init();
  const free = fs.statfsSync(home);
  if (free.bavail * free.bsize < 3 * 1024 ** 3) throw Error('剩余空间不足 3 GiB');
  return runExport(exportWorkspace, config, receive);
}

async function runExport(exporter, config, consume) {
  const child = spawn('ssh', ['-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=10',
    'ubuntu@10.1.131.37', 'sudo -n k3s kubectl exec -i -n mamage deploy/school-mamage-api -- node -'],
  { stdio: ['pipe', 'pipe', 'inherit'] });
  const finished = once(child, 'close').then(([code]) => code, () => 1);
  child.stdin.on('error', () => child.kill());
  child.stdin.end('(' + exporter.toString() + ')(' + JSON.stringify(config) +
    ').catch(e=>{console.error(e.code||e.name);process.exit(1)})');
  try {
    return await consume(readline.createInterface({ input: child.stdout }), finished);
  } finally { child.kill(); }
}

if (require.main === module) sync(process.argv.slice(2)).catch(err => {
  console.error('同步未完成，原副本保持不变。', err.code || (err.name === 'Error' ? err.message : err.name));
  process.exitCode = 1;
});
module.exports = { options, receive, runExport };
