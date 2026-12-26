const assert = require('node:assert/strict');
process.env.ORGANIZATION_UNITS_ACTIVE = '1';
process.env.MEDIA_URL_SECRET = 'isolated-media-acl-test';
let activeUnit = 1;
let viewOrganizationPhotos = 1;
let role = 'member';
let shareActive = true;
const original = 'uploads/2025/10/01/private.jpg';
const thumbnail = 'uploads/2025/10/01/thumb_private.jpg';
const photo = { id: 77, photo_id: 77, project_id: 9, organization_id: 2, unit_id: 1,
  photographer_id: 9,
  url: `/${original}`, thumb_url: `/${thumbnail}` };
const db = { async query(sql) {
  if (sql.includes('FROM organization_units WHERE')) return [[{ id: 1 }]];
  if (sql.includes('organization_admin_grants')) return [[]];
  if (sql.includes('SELECT active_unit_id')) return [[{ active_unit_id: activeUnit, view_organization_photos: viewOrganizationPhotos }]];
  if (sql.includes('SELECT m.role')) return [[{ role }]];
  if (sql.includes('FROM photos WHERE id')) return [[photo]];
  if (sql.includes('FROM photos ph LEFT JOIN projects')) return [[photo]];
  if (sql.includes('FROM users WHERE id')) return [[{ id: 7, organization_id: 2, role: 'photographer' }]];
  if (sql.includes('internal_shares')) return [[]];
  if (sql.includes('FROM share_links')) return [shareActive ? [{ id: 3, share_type: 'project', project_id: 9, sync_mode: 'automatic' }] : []];
  throw new Error(`Unexpected SQL: ${sql}`);
} };
const mock = (name, exports) => { const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports }; };
mock('../db', { pool: db, UPLOAD_BASE_URL: 'https://media.test/api/image', buildUploadUrl: p => `https://media.test/api/image/${p.replace(/^\//,'')}` });
mock('../lib/cos_storage', { keyFromUrlOrPath: value => String(value).replace(/^\//, '') });
const media = require('../lib/media_access');
const access = require('../lib/workspace_access');
const avatar = require('../lib/user_avatar');

async function verifyConcurrentPrincipalReads() {
  process.env.IAM_ACCOUNT_GUARD = '1';
  activeUnit = 1;
  const reads = [];
  let state = { disabled: 0, media_revoked_before: 0 };
  let failAccountRead = false;
  let pausePhotoAccess;
  const fixture = {
    async query(sql, params) {
      reads.push({ sql, params });
      if (sql.includes('FROM iam_user_state')) {
        if (failAccountRead) throw new Error('account read unavailable');
        return [[state]];
      }
      if (sql.includes('FROM users u')) return [[{ id: 7, organization_id: 2, role: 'photographer' }]];
      if (sql.includes('SELECT m.role') && params[1] !== 1) return [[]];
      if (sql.includes('FROM photos WHERE id') || sql.includes('FROM photos ph LEFT JOIN projects')) {
        const id = Number(params[0]);
        if (sql.includes('FROM photos ph LEFT JOIN projects') && pausePhotoAccess) await pausePhotoAccess();
        return [[{ ...photo, id, url: `/uploads/private-${id}.jpg` }]];
      }
      return db.query(sql, params);
    },
  };
  const items = Array.from({ length: 6 }, (_, index) => {
    const id = index + 100;
    const key = `uploads/private-${id}.jpg`;
    const tokenFor = workspaceId => new URL(media.buildMediaUrl(`/${key}`, {
      userId: 7, photoId: id, workspaceId,
    })).searchParams.get('ma');
    return { key, token: tokenFor(1), otherWorkspace: tokenFor(2) };
  });
  const authorize = ({ key, token }, coalescePrincipal) => media.authorizeMediaKey(key, token, fixture, { coalescePrincipal });
  const batch = enabled => Promise.all(items.map(item => authorize(item, enabled)));
  const baseline = await batch(false);
  assert.deepEqual(baseline, Array(6).fill(true));
  assert.equal(reads.length, 48);
  reads.length = 0;
  assert.deepEqual(await batch(true), baseline);
  assert.equal(reads.length, 18);
  for (const predicate of ['FROM photos WHERE id', 'FROM photos ph LEFT JOIN projects']) {
    assert.deepEqual(reads.filter(read => read.sql.includes(predicate)).map(read => Number(read.params[0])),
      [100, 101, 102, 103, 104, 105]);
  }

  const [first, second] = items;
  assert.deepEqual(await Promise.all([authorize(first, true), authorize({ ...second, token: second.otherWorkspace }, true)]),
    [true, false], 'Concurrent membership lookups use the workspace in each URL');
  assert.equal(await authorize({ ...first, token: second.token }, true), false, 'A different photo token cannot open the same key');

  // Both tokens can share the same account read, but each keeps its own issuance check.
  const cutoff = media.verifyPayload(first.token).i;
  state = { disabled: 0, media_revoked_before: cutoff };
  await new Promise(resolve => setTimeout(resolve, Math.max(1, cutoff - Date.now() + 1)));
  const freshToken = new URL(media.buildMediaUrl(`/${second.key}`, {
    userId: 7, photoId: 101, workspaceId: 1,
  })).searchParams.get('ma');
  assert.deepEqual(await Promise.all([authorize(first, true), authorize({ ...second, token: freshToken }, true)]), [false, true]);

  const { promise: readingPhoto, resolve: photoReadStarted } = Promise.withResolvers();
  const { promise: resumePhoto, resolve: releasePhotoRead } = Promise.withResolvers();
  pausePhotoAccess = () => {
    photoReadStarted();
    return resumePhoto;
  };
  const earlierRequest = authorize({ ...second, token: freshToken }, true);
  await Promise.race([readingPhoto, earlierRequest.then(() => assert.fail('Expected a pending per-photo access check'))]);
  pausePhotoAccess = null;
  state = { disabled: 1, media_revoked_before: 0 };
  try {
    assert.equal(await authorize({ ...second, token: freshToken }, true), false,
      'The next request sees revocation while the earlier request is still reading its photo');
  } finally {
    releasePhotoRead();
    assert.equal(await earlierRequest, true);
  }

  failAccountRead = true;
  const failed = await Promise.allSettled(items.map(item => authorize(item, true)));
  assert.ok(failed.every(result => result.status === 'rejected' && result.reason.message === 'account read unavailable'));
  failAccountRead = false;
  state = { disabled: 0, media_revoked_before: 0 };
  assert.deepEqual(await batch(true), baseline, 'A failed in-flight read is removed before retry');
}

(async () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../db'), 'utf8');
  const context = {
    URL, Buffer, crypto: require('node:crypto'), MEDIA_URL_SECRET: process.env.MEDIA_URL_SECRET,
    UPLOAD_BASE_URL: 'https://media.test/api/image', INTERNAL_UPLOAD_BASE_URL: 'http://127.0.0.1:8080/api/image',
    buildUploadUrl: value => /^https?:/.test(value) ? value : `https://media.test/api/image${value}`,
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function buildInternalMediaUrl('), source.indexOf('module.exports =')), context);
  const internal = new URL(context.buildInternalMediaUrl(`/${original}`));
  assert.equal(internal.origin, 'http://127.0.0.1:8080');
  assert.equal(media.verifyPayload(internal.searchParams.get('ma')).t, 'service');
  assert.equal(await media.authorizeMediaKey(original, internal.searchParams.get('ma'), db), true, 'background analysis must retain access to legacy photos');
  const foreign = `https://external.test/api/image/${original}`;
  assert.equal(context.buildInternalMediaUrl(foreign), foreign, 'never send internal service capabilities to a foreign host');
  assert.equal(await media.authorizeMediaKey(original, null, db), false, 'global legacy signatures must not authorize private photos');
  const url = new URL(media.buildMediaUrl(`/${original}`, { userId: 7, photoId: 77 }));
  assert(url.searchParams.has('ma'), 'legacy keys also need a resource-scoped token');
  assert.equal(await media.authorizeMediaKey(original, url.searchParams.get('ma'), db), true);
  viewOrganizationPhotos = 0;
  role = 'manager';
  const request = () => ({ user: { id: 7, organization_id: 2, role: 'admin' }, get: () => undefined });
  assert.equal(await media.authorizeMediaKey(original, url.searchParams.get('ma'), db), false, 'Changing the switch revokes delivery through an already issued proxy URL');
  for (const action of ['read', 'metadata', 'delete']) {
    await assert.rejects(access.requirePhotosAccess(request(), [77], action, db), { code: 'PHOTO_NOT_FOUND' });
  }
  photo.photographer_id = 7;
  assert.equal(await media.authorizeMediaKey(original, url.searchParams.get('ma'), db), true, 'Owner keeps access');
  assert.equal((await access.requirePhotosAccess(request(), [77], 'read', db))[0].id, 77);
  photo.photographer_id = 9;
  viewOrganizationPhotos = 1;
  assert.equal(await media.authorizeMediaKey(original, url.searchParams.get('ma'), db), true);
  activeUnit = 2;
  assert.equal(await media.authorizeMediaKey(original, url.searchParams.get('ma'), db), false, 'changing units must revoke old private access');
  const share = new URL(media.buildMediaUrl(`/${thumbnail}`, { shareId: 3, photoId: 77 }));
  assert.equal(await media.authorizeMediaKey(thumbnail, share.searchParams.get('ma'), db), true);
  shareActive = false;
  assert.equal(await media.authorizeMediaKey(thumbnail, share.searchParams.get('ma'), db), false);
  assert.equal(avatar.validAvatar(`/${original}`,7),false);
  assert.equal(avatar.buildAvatarUrl(`/${original}`,7),null);
  assert.equal(avatar.validAvatar('/uploads/avatars/8/a.jpg',7),false);
  assert.equal(avatar.validAvatar('/uploads/avatars/7/a.jpg',7),true);
  await verifyConcurrentPrincipalReads();
  process.env.ORGANIZATION_UNITS_ACTIVE = '0';
  await assert.rejects(access.resolveWorkspace({ user: { id:7,organization_id:2 }, get:()=>undefined }, db), e=>e.status===503);
  delete process.env.ORGANIZATION_UNITS_ACTIVE;
  await assert.rejects(access.resolveWorkspace({ user: { id:7,organization_id:2 }, get:()=>undefined }, db), e=>e.status===503);
  assert.equal(access.projectListScope({enabled:false}).sql,'p.unit_id IS NULL');
  console.log('PASS: media ACL, current unit, revocation, in-flight principal reads and fail-closed configuration');
})().catch(error=>{ console.error(error);process.exitCode=1; });
