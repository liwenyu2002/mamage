const assert = require('node:assert/strict');
const http = require('node:http');
const sharp = require('sharp');
const { test } = require('node:test');
const db = require.resolve('../db');
require.cache[db] = { id: db, filename: db, loaded: true, exports: { buildInternalMediaUrl: url => url } };
const { getFaceAvatarDataUrl } = require('../lib/face_avatar');

test('avatars match displayed photo orientation, respect corrected boxes and recover from a failed fetch', async () => {
  const raw = Buffer.alloc(160 * 100 * 3);
  for (let y = 0; y < 100; y++) for (let x = 0; x < 160; x++) {
    const start = (y * 160 + x) * 3;
    raw[start] = x < 80 ? 230 : 25;
    raw[start + 1] = y < 50 ? 210 : 20;
    raw[start + 2] = x >= 80 ? 220 : 30;
  }
  const pictures = new Map();
  for (let orientation = 1; orientation <= 8; orientation++) {
    pictures.set('/' + orientation, await sharp(raw, {raw:{width:160,height:100,channels:3}})
      .jpeg({quality:96}).withMetadata({orientation}).toBuffer());
  }
  const requests = new Map();
  const server = http.createServer((req, res) => {
    const count = (requests.get(req.url) || 0) + 1; requests.set(req.url, count);
    if (req.url === '/retry' && count === 1) { res.writeHead(503).end(); return; }
    res.setHeader('content-type', 'image/jpeg');
    res.end(pictures.get(req.url) || pictures.get('/1'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const base = {id:100, bbox_x:.72, bbox_y:.18, bbox_w:.08, bbox_h:.08, bbox_unit:'ratio'};
    async function colorAt(buffer, x=.5, y=.5) {
      const {data, info} = await sharp(buffer).autoOrient().removeAlpha().raw().toBuffer({resolveWithObject:true});
      const i = (Math.floor(y*info.height)*info.width + Math.floor(x*info.width))*info.channels;
      return [...data.subarray(i,i+3)];
    }
    const avatar = async row => {
      const data = await getFaceAvatarDataUrl(row, 64);
      assert.ok(data?.startsWith('data:image/jpeg;base64,'));
      return Buffer.from(data.split(',')[1], 'base64');
    };
    for (let orientation = 1; orientation <= 8; orientation++) {
      const row = {...base, photo_url:origin+'/'+orientation, id:orientation};
      const crop = await avatar(row);
      const expected = await colorAt(pictures.get('/'+orientation), .76, .22);
      const got = await colorAt(crop);
      assert(got.every((v,i) => Math.abs(v-expected[i]) < 8), 'Wrong image region for EXIF orientation '+orientation);
    }
    const same = { ...base, photo_url:origin+'/same'};
    const concurrent = await Promise.all(Array.from({length:6}, () => avatar(same)));
    assert.equal(requests.get('/same'), 1);
    assert(await concurrent[0].equals(await avatar(same)));
    const changed = await avatar({...same, bbox_x:.12});
    assert(!(await changed.equals(concurrent[0])), 'A corrected box with the same face ID must invalidate the crop');
    const retry = {...base,id:101,photo_url:origin+'/retry'};
    assert.equal(await getFaceAvatarDataUrl(retry,64),null);
    assert(await avatar(retry));
    assert(await avatar({...base,id:103,photo_url:origin+'/1',bbox_x:.98,bbox_y:.98,bbox_w:.015,bbox_h:.015}));
  } finally { await new Promise(resolve => server.close(resolve)); }
});
