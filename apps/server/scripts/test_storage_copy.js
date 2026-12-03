const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

test('single and multipart copies are bound to the source version returned by storage', async t => {
  const first = '"source-one"', second = '"source-two"';
  let version, size, replaceAtPart, reads, aborted, completed, parts;
  const reset = (bytes, part) => {
    version = first; size = bytes; replaceAtPart = part; reads = 0; aborted = 0; completed = 0; parts = [];
  };
  const server = http.createServer((req, res) => {
    const query = new URL(req.url, 'http://fixture').searchParams;
    const xml = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/xml' });
      res.end(body);
    };
    if (req.method === 'HEAD') {
      reads++;
      res.writeHead(200, { ETag: version, 'Content-Length': size, 'Content-Type': 'image/jpeg' });
      return res.end();
    }
    if (req.method === 'POST' && query.has('uploads')) return xml(200, '<InitiateMultipartUploadResult><UploadId>fixture</UploadId></InitiateMultipartUploadResult>');
    if (req.method === 'DELETE') { aborted++; res.writeHead(204); return res.end(); }
    if (req.method === 'POST' && query.has('uploadId')) { completed++; return xml(200, '<CompleteMultipartUploadResult/>'); }
    if (req.method !== 'PUT') return xml(400, '<Error><Code>UnhandledFixtureRequest</Code></Error>');
    const number = Number(query.get('partNumber')) || 0;
    if (number === replaceAtPart) version = second;
    const condition = req.headers['x-amz-copy-source-if-match'];
    if (condition && condition !== version) return xml(412, '<Error><Code>PreconditionFailed</Code><Message>Source changed</Message></Error>');
    parts.push({ number, condition, version });
    const type = number ? 'CopyPartResult' : 'CopyObjectResult';
    return xml(200, '<' + type + '><ETag>"copied"</ETag></' + type + '>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  Object.assign(process.env, { COS_SECRET_ID: 'fixture-id', COS_SECRET_KEY: 'fixture-secret', COS_BUCKET: 'fixture',
    COS_REGION: 'us-east-1', COS_FORCE_PATH_STYLE: '1', COS_BASE_URL: 'http://127.0.0.1:' + server.address().port });
  const storage = require('../lib/cos_storage');
  const key = 'uploads/source.jpg', target = 'uploads/copy.jpg';
  reset(100, 0);
  await assert.rejects(storage.copyObject(key, target), e => e.$metadata?.httpStatusCode === 412);
  assert.deepEqual(parts, []);

  reset(100, -1);
  const snapshot = await storage.copySourceInfo(key);
  version = second;
  await assert.rejects(storage.copyObject(key, target, { sourceInfo: snapshot }), storage.copySourceChanged);
  assert.equal(reads, 1);
  assert.deepEqual(parts, []);

  reset(5 * 1024 ** 3, 2);
  const options = { partSize: 2 * 1024 ** 3 };
  await assert.rejects(storage.copyObject(key, target, options), e => e.$metadata?.httpStatusCode === 412);
  assert.deepEqual(parts, [{ number: 1, condition: first, version: first }]);
  assert.equal(aborted, 1);
  assert.equal(completed, 0);

  reset(5 * 1024 ** 3, -1);
  const sourceInfo = await storage.copySourceInfo(key);
  const copied = await storage.copyObject(key, target, { ...options, sourceInfo });
  assert.deepEqual(copied, { key: target, size });
  assert.equal(reads, 1, 'The planned version supplies size and type without a second HEAD');
  assert.deepEqual(parts.map(p => p.condition), [first, first, first]);
  assert.equal(completed, 1);
});
