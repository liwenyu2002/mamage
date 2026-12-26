const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID, getRandomValues } = require('node:crypto');
const path = require('node:path');
const vm = require('node:vm');
const { transformFileSync } = require('@babel/core');

const utils = path.resolve(__dirname, '../src/utils');
const code = filename => transformFileSync(path.join(utils, filename), {
  babelrc: false, configFile: false,
  plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
}).code;
const submissionCode = code('newsSubmission.js');
const idCode = code('clientRequestId.js');
const scope = 'mamage.aiNewsWriter.draft.v2:7:11:press_release';
const manuscript = { form: { sourceMaterial: '开放日现场采访'.repeat(4000), eventName: '校园开放日' },
  selectedPhotos: [{ id: 4 }, { id: 2 }], channels: ['press_release'] };

function sessionStorage() {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}

function page(storage, crypto) {
  const ids = { exports: {} }, submission = { exports: {} };
  const context = vm.createContext({ crypto, TextEncoder });
  Object.defineProperty(context, 'sessionStorage', { get: () => typeof storage === 'function' ? storage() : storage });
  context.require = name => {
    assert.equal(name, '../services/httpError.mjs');
    return require(path.resolve(utils, name));
  };
  context.exports = ids.exports;
  vm.runInContext(idCode, context);
  context.require = name => {
    assert.equal(name, './clientRequestId');
    return ids.exports;
  };
  context.exports = submission.exports;
  vm.runInContext(submissionCode, context);
  return { ...submission.exports,
    getNewsSubmissionId: (...args) => submission.exports.prepareNewsSubmission(...args).clientRequestId };
}

test('unchanged input reuses its request ID after no response, refresh and switching scopes', () => {
  const storage = sessionStorage();
  const first = page(storage, { randomUUID });
  const id = first.getNewsSubmissionId(scope, manuscript);
  assert.equal(first.prepareNewsSubmission(scope, manuscript).replay, true);
  assert.equal(first.getNewsSubmissionId(scope, manuscript), id);
  for (const other of [
    'mamage.aiNewsWriter.draft.v2:8:11:press_release',
    'mamage.aiNewsWriter.draft.v2:7:12:press_release',
    'mamage.aiNewsWriter.draft.v2:7:11:xiaohongshu',
  ]) assert.notEqual(first.getNewsSubmissionId(other, manuscript), id);
  const refreshed = page(storage, { getRandomValues });
  assert.equal(refreshed.getNewsSubmissionId(scope, {
    channels: manuscript.channels, selectedPhotos: manuscript.selectedPhotos,
    form: { eventName: manuscript.form.eventName, sourceMaterial: manuscript.form.sourceMaterial },
  }), id);
  for (const value of storage.values.values()) {
    assert.ok(value.length < 150);
    assert.deepEqual(Object.keys(JSON.parse(value)).sort(), ['fingerprint', 'requestId']);
    assert.doesNotMatch(value, /开放日|sourceMaterial|selectedPhotos/);
  }
});

test('changes and success rotate the ID, and a late receipt cannot clear a newer request', () => {
  const storage = sessionStorage();
  const editor = page(storage, { randomUUID });
  const first = editor.getNewsSubmissionId(scope, manuscript);
  const edited = { ...manuscript, selectedPhotos: [...manuscript.selectedPhotos].reverse() };
  const second = editor.getNewsSubmissionId(scope, edited);
  assert.notEqual(first, second);
  editor.completeNewsSubmission(scope, first);
  assert.equal(editor.getNewsSubmissionId(scope, edited), second);
  editor.completeNewsSubmission(scope, second);
  assert.equal(storage.values.size, 0);
  const third = page(storage).getNewsSubmissionId(scope, edited);
  assert.notEqual(third, second);
  assert.match(third, /^request-/);
});

test('storage access denied falls back to page memory on HTTP without crypto', () => {
  const editor = page(() => { throw new Error('SecurityError'); });
  const first = editor.getNewsSubmissionId(scope, manuscript);
  assert.match(first, /^request-/);
  assert.equal(editor.getNewsSubmissionId(scope, manuscript), first);
  editor.completeNewsSubmission(scope, first);
  assert.notEqual(editor.getNewsSubmissionId(scope, manuscript), first);
});

test('a temporary write failure does not reuse the stale persisted ID', () => {
  const backing = sessionStorage();
  const editor = page(backing, { getRandomValues });
  const first = editor.getNewsSubmissionId(scope, manuscript);
  const originalSet = backing.setItem;
  backing.setItem = () => { throw new Error('QuotaExceededError'); };
  const edited = { ...manuscript, writingRequirements: '保留当事人的原话' };
  const second = editor.getNewsSubmissionId(scope, edited);
  assert.notEqual(second, first);
  assert.equal(editor.getNewsSubmissionId(scope, edited), second);
  assert.equal(JSON.parse(backing.values.values().next().value).requestId, first);
  backing.setItem = originalSet;
  assert.equal(editor.getNewsSubmissionId(scope, edited), second);
  assert.equal(page(backing).getNewsSubmissionId(scope, edited), second);
});

test('failed removal suppresses the completed ID, including after storage recovers', () => {
  const backing = sessionStorage();
  const editor = page(backing, { randomUUID });
  const first = editor.getNewsSubmissionId(scope, manuscript);
  const originalRemove = backing.removeItem;
  backing.removeItem = () => { throw new Error('SecurityError'); };
  editor.completeNewsSubmission(scope, first);
  backing.removeItem = originalRemove;
  assert.notEqual(editor.getNewsSubmissionId(scope, manuscript), first);
});

test('invalid stored records or missing scopes cannot reuse a request ID', () => {
  const backing = sessionStorage();
  const editor = page(backing, { randomUUID });
  const first = editor.getNewsSubmissionId(scope, manuscript);
  const key = backing.values.keys().next().value;
  backing.setItem(key, '{broken');
  assert.notEqual(editor.getNewsSubmissionId(scope, manuscript), first);
  assert.notEqual(editor.getNewsSubmissionId(null, manuscript), editor.getNewsSubmissionId(null, manuscript));
  assert.equal(backing.values.size, 1);
});

test('replaying an unacknowledged retry reuses its original version, including zero or legacy absence', () => {
  for (const count of [undefined, 0, 3]) {
    const storage = sessionStorage();
    const key = scope + ':retry:904';
    const job = { jobId: '904' };
    const original = page(storage, { randomUUID }).prepareNewsSubmission(key, job, count);
    const reopened = page(storage, { randomUUID });
    const retry = reopened.prepareNewsSubmission(key, job, 4);
    assert.equal(retry.clientRequestId, original.clientRequestId);
    assert.equal(retry.expectedRetryCount, count);
    assert.equal(retry.replay, true);
    reopened.completeNewsSubmission(key, retry.clientRequestId);
    const next = reopened.prepareNewsSubmission(key, job, 4);
    assert.notEqual(next.clientRequestId, original.clientRequestId);
    assert.equal(next.expectedRetryCount, 4);
  }
});
