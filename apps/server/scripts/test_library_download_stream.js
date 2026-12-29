const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { IncomingMessage, ServerResponse } = require('node:http');
const { PassThrough, Readable } = require('node:stream');
const express = require('express');

// Keep the real HTTP writer, bounded stream and audit lifecycle entirely in memory.
function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename:id, loaded:true, exports };
}
stub('../db', {});
stub('../lib/cos_storage', {});
stub('../lib/shared_rate_limit', { createRateLimit:() => ({ take:async () => ({ allowed:true }) }) });
stub('../lib/library_policy', {
  libraryConfig:() => ({}), libraryPeer:() => '10.1.2.3',
  libraryClient:async () => ({ name:'reader', workspaces:'*' }),
});
stub('../lib/queries/library', {
  workspaces:async () => [{ id:1, organizationId:2 }],
  photos:async () => [{ id:3, albumId:4 }],
});
stub('../lib/college_window_media', {
  originalObject:() => ({ key:'photo.jpg', extension:'.jpg', contentType:'image/jpeg' }),
});
const { createLibraryRouter } = require('../routes/library');

async function download(chunks, length) {
  const rows = [];
  const db = { async query({ sql }, params) {
    if (sql.startsWith('INSERT INTO library_transfer_audit')) rows.push(params[0]);
  } };
  const socket = new PassThrough();
  const source = typeof chunks === 'function' ? chunks(socket) : Readable.from(chunks);
  const store = { getObject:async () => ({ Body:source, ContentLength:length }) };
  const app = express();
  app.use(createLibraryRouter({ env:{ REQUEST_LOGS:'0' }, db, store }));
  // pipeline destroys the socket on a mid-stream failure.
  socket.on('error', error => assert.match(error.message, /^MEDIA_(INCOMPLETE|TOO_LARGE)$/));
  let wire = '';
  socket.on('data', chunk => { wire += chunk.toString(); });
  const req = new IncomingMessage(socket);
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.method = 'GET';
  req.url = '/workspaces/1/photos/3/download';
  const res = new ServerResponse(req);
  res.assignSocket(socket);
  await new Promise(resolve => {
    res.once('finish', resolve);
    res.once('close', resolve);
    app.handle(req, res);
  });
  assert.equal(source.destroyed, true);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].outcome, 'started');
  assert.equal(rows[1].request_id, rows[0].request_id);
  return { wire, row:rows[1] };
}

for (const [name, chunks, length] of [
  ['zero-length original', [], 0],
  ['empty stream without Content-Length', [], undefined],
  ['EOF before first byte', [], 7],
  ['oversized first chunk', ['photo'], 3],
  ['overrun after a complete first chunk', ['abc', 'extra'], 3],
]) {
  test(name + ' returns an auditable 502', async () => {
    const { wire, row } = await download(chunks, length);
    assert.equal(row.outcome, 'failed');
    assert.equal(row.reason, 'upstream');
    assert.equal(row.http_status, 502);
    assert.equal(row.expected_bytes, length ?? null);
    assert.equal(row.bytes_sent, 0);
    assert.equal(row.sha256, null);
    assert.match(wire, /^HTTP\/1.1 502 /);
    assert.ok(wire.includes('X-MaMage-Request-Id: ' + row.request_id));
    assert.doesNotMatch(wire, /Content-Disposition|photo/i);
    assert.ok(wire.endsWith('{"error":"MEDIA_UNAVAILABLE"}'));
  });
}

test('client disconnect while waiting for the first byte cancels the read', async () => {
  const { wire, row } = await download(socket => new Readable({ read() { socket.destroy(); } }), 11);
  assert.equal(wire, '');
  assert.equal(row.outcome, 'interrupted');
  assert.equal(row.http_status, null);
  assert.equal(row.expected_bytes, 11);
  assert.equal(row.sha256, null);
});

test('invalid object lengths never reach the response headers or the audit byte count', async () => {
  for (const length of [NaN, -1, 2.5, 'unknown']) {
    const { wire, row } = await download(['abc', 'def'], length);
    assert.match(wire, /^HTTP\/1.1 502 /);
    assert.equal(row.expected_bytes, null);
    assert.equal(row.bytes_sent, 0);
    assert.equal(row.outcome, 'failed');
    assert.doesNotMatch(wire, /Content-Disposition|abcdef/i);
  }
});

for (const length of [11, undefined]) {
  test('hashes each chunk once ' + (length ? 'with' : 'without') + ' Content-Length', async () => {
    const { wire, row } = await download(['photo', ' bytes'], length);
    assert.ok(wire.endsWith(length ? '\r\n\r\nphoto bytes' : '5\r\nphoto\r\n6\r\n bytes\r\n0\r\n\r\n'));
    assert.equal(row.outcome, 'completed');
    assert.equal(row.bytes_sent, 11);
    assert.equal(row.expected_bytes, length ?? null);
    assert.deepEqual(row.sha256, createHash('sha256').update('photo bytes').digest());
  });
}

for (const [name, chunks] of [['truncation', ['photo']], ['overrun', ['photo',' excess']]]) {
  test(name + ' after the first chunk keeps the partial 200 and has no digest', async () => {
    const { wire, row } = await download(chunks, 11);
    assert.ok(wire.endsWith('\r\n\r\nphoto'));
    assert.equal(row.outcome, 'failed');
    assert.equal(row.http_status, 200);
    assert.equal(row.bytes_sent, 5);
    assert.equal(row.expected_bytes, 11);
    assert.equal(row.sha256, null);
  });
}

test('trailing bytes cannot complete a declared length on the wire', async () => {
  const { wire, row } = await download(['abc', 'de', 'extra'], 5);
  assert.equal(row.outcome, 'failed');
  assert.equal(row.sha256, null);
  assert.equal(row.bytes_sent, 3);
  assert.ok(wire.endsWith('\r\n\r\nabc'));
});
