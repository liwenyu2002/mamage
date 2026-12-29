const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSource } = require('./fixtures/hook.cjs');

function createStaging() {
  let rows = [];
  const staging = loadSource('useUploadStaging.js', {
    react: {
      useState: initial => [initial, value => { if (Array.isArray(initial)) rows = value; }],
      useRef: current => ({ current }), useMemo: compute => compute(), useEffect() {},
    },
    './ui': {},
    './utils/uploadProgress': require('../src/utils/uploadProgress.js'),
    './utils/stagedFileDedup': require('../src/utils/stagedFileDedup.js'),
    './utils/recordId': require('../src/utils/recordId.js'),
    './services/photoService': {
      isNeverBrowserPreviewable: () => false, isVideoFile: () => false, resetPhotoUploadIntent() {},
    },
  });
  return { ...staging.default(), groups: () => staging.stagedFilesBySection(rows, true) };
}

// Same metadata, different bytes. Pause the actual comparison before either file is published.
async function holdSelection(staging, section) {
  const files = ['a', 'b'].map(value => new File([value], section + '.jpg', { lastModified: 1 }));
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const slice = files[1].slice.bind(files[1]);
  files[1].slice = (...range) => ({
    async arrayBuffer() {
      started.resolve();
      await resume.promise;
      return slice(...range).arrayBuffer();
    },
  });
  const added = staging.add(files, section);
  await started.promise;
  return { files, added, release: resume.resolve };
}

test('查重期间删除空环节，该批文件进入未归类，其他环节继续查重', async () => {
  const staging = createStaging();
  const pending = await holdSelection(staging, '2');
  const other = await holdSelection(staging, '3');
  staging.unassignSection(2);
  pending.release();
  assert.equal(await pending.added, 2);
  assert.ok(staging.isCheckingFiles());
  other.release();
  assert.equal(await other.added, 2);
  assert.equal(staging.isCheckingFiles(), false);
  const groups = staging.groups();
  assert.equal(groups.has('2'), false);
  assert.deepEqual([...groups.get('')], pending.files);
  assert.deepEqual([...groups.get('3')], other.files);
});

test('删除唯一环节后复用编号，已暂存和仍在查重的旧文件都不会进入新环节', async () => {
  const staging = createStaging();
  const old = new File(['old'], 'old.jpg'), fresh = new File(['new'], 'new.jpg');
  await staging.add([old], '1');
  const pending = await holdSelection(staging, '1');
  staging.unassignSection(1);
  await staging.add([fresh], '1');
  pending.release();
  assert.equal(await pending.added, 2);
  const groups = staging.groups();
  assert.deepEqual([...groups.get('1')], [fresh]);
  assert.deepEqual([...groups.get('')], [old, ...pending.files]);
});

test('删除环节后取消建册，未完成的查重不会把文件带入下一次建册', async () => {
  const staging = createStaging();
  const pending = await holdSelection(staging, '1');
  staging.unassignSection(1);
  staging.clear();
  const next = await holdSelection(staging, '1');
  pending.release();
  assert.equal(await pending.added, 0);
  assert.ok(staging.isCheckingFiles());
  next.release();
  assert.equal(await next.added, 2);
  const groups = staging.groups();
  assert.deepEqual([...groups.keys()], ['1']);
  assert.deepEqual([...groups.get('1')], next.files);
});
