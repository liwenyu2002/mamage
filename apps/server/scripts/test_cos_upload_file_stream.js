const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { buffer } = require('node:stream/consumers');
const vm = require('node:vm');

function fixture(send, filesystem = fs) {
  const file = require.resolve('../lib/cos_storage');
  const load = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, URL, process: { env: {} },
    require(name) {
      if (name === 'fs') return filesystem;
      if (name === '../config/keys') return { COS_SECRET_ID: 'test', COS_SECRET_KEY: 'test', COS_BUCKET: 'test' };
      if (name === '../db') return { signMediaQuery: () => '' };
      if (name === '@aws-sdk/client-s3') return {
        PutObjectCommand: load(name).PutObjectCommand,
        S3Client: class { constructor() { this.send = send; } },
      };
      return load(name);
    },
  });
  return module.exports;
}

test('uploadFile closes an unread file on immediate storage failure', async t => {
  const failure = new Error('upload rejected');
  let body;
  const storage = fixture(async ({ input }) => {
    body = input.Body;
    t.after(() => body.destroy());
    assert.ok(Number.isInteger(body.fd), 'storage must only receive an open stream');
    throw failure;
  });
  await assert.rejects(storage.uploadFile('uploads/test.bin', __filename), error => error === failure);
  assert.equal(body.bytesRead, 0);
  assert.equal(body.destroyed, true);
  if (!body.closed) await once(body, 'close');
  assert.equal(body.fd, null);
});

test('a file removed between stat and open rejects without starting storage', async () => {
  let uploads = 0;
  const storage = fixture(async () => { uploads++; }, {
    ...fs, createReadStream: () => fs.createReadStream(__filename + '/missing'),
  });
  await assert.rejects(storage.uploadFile('uploads/test.bin', __filename), { code: 'ENOTDIR' });
  assert.equal(uploads, 0);
});

test('uploadFile sends the whole file and preserves the storage response', async () => {
  const expected = fs.readFileSync(__filename);
  const response = { ETag: 'test' };
  const storage = fixture(async ({ input }) => {
    assert.equal(input.ContentLength, expected.length);
    assert.deepEqual(await buffer(input.Body), expected);
    return response;
  });
  const result = await storage.uploadFile('uploads/test.bin', __filename);
  assert.equal(result.key, 'uploads/test.bin');
  assert.equal(result.data, response);
});
