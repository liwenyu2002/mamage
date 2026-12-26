import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  videoPublicationKey, readVideoPublicationState, publicationHeadIds, saveVideoPublicationDraft,
  writeVideoPublicationRecovery, readVideoPublicationRecovery, promoteVideoPublicationDraft, mergePublicationVersions,
} from '../src/utils/videoPublicationDraft.mjs';

function storage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
    removeItem(key) { values.delete(key); },
  };
}

function fixture(t) {
  globalThis.localStorage = storage();
  globalThis.sessionStorage = storage();
  t.after(() => { delete globalThis.localStorage; delete globalThis.sessionStorage; });
  return videoPublicationKey(7, 11, 42);
}

const draft = body => ({ body, topics: '' });
const readHeads = key => publicationHeadIds(readVideoPublicationState(key), 'wechat');
const save = (key, writer, expected, body, resolveConflict = false) =>
  saveVideoPublicationDraft(key, 'wechat', draft(body), { writer, expected, resolveConflict });

test('stale writers cannot overwrite a saved platform revision', t => {
  const key = fixture(t);
  const a = save(key, 'A', [], '初稿');
  const b = save(key, 'B', [a.id], '乙修改');
  assert.equal(save(key, 'A', [a.id], '甲修改').status, 'conflict');
  assert.deepEqual(readHeads(key), [b.id]);
  assert.equal(readVideoPublicationState(key).heads.wechat[0].draft.body, '乙修改');
});

test('both writes survive when two tabs read the same base before either writes', t => {
  const key = fixture(t);
  const base = save(key, 'initial', [], '初稿');
  const nativeWrite = localStorage.setItem;
  localStorage.setItem = function (keyToWrite, value) {
    localStorage.setItem = nativeWrite;
    assert.equal(save(key, 'B', [base.id], '乙修改').status, 'saved');
    nativeWrite.call(this, keyToWrite, value);
  };
  assert.equal(save(key, 'A', [base.id], '甲修改').status, 'saved');
  const heads = readVideoPublicationState(key).heads.wechat;
  assert.deepEqual(heads.map(item => item.draft.body).sort(), ['乙修改', '甲修改']);
  const chosen = mergePublicationVersions(heads.find(item => item.writer === 'A').draft, heads.map(item => item.draft));
  assert.equal(saveVideoPublicationDraft(key, 'wechat', chosen, {
    writer: 'A', expected: readHeads(key), resolveConflict: true,
  }).status, 'saved');
  const [{ draft: resolved }] = readVideoPublicationState(key).heads.wechat;
  assert.equal(resolved.body, '甲修改');
  assert.deepEqual(resolved.previousVersions.map(item => item.body), ['乙修改']);
});

test('an unreadable or full store is left intact and recovery remains in the tab', t => {
  const key = fixture(t);
  localStorage.setItem(key, JSON.stringify({ wechat: draft('已保存文字') }));
  const base = readHeads(key);
  const nativeRead = localStorage.getItem;
  const nativeWrite = localStorage.setItem;
  localStorage.getItem = () => { throw Error('storage disabled'); };
  assert.equal(save(key, 'A', base, '恢复文本').status, 'unavailable');
  assert.equal(writeVideoPublicationRecovery(key, 'wechat', { draft: draft('恢复文本'), expected: base }), true);
  localStorage.getItem = nativeRead;
  localStorage.setItem = () => { throw Error('quota exceeded'); };
  assert.equal(save(key, 'A', base, '恢复文本').status, 'unavailable');
  assert.equal(readVideoPublicationState(key).heads.wechat[0].draft.body, '已保存文字');
  assert.equal(readVideoPublicationRecovery(key).wechat.draft.body, '恢复文本');
  localStorage.setItem = nativeWrite;
  assert.equal(save(key, 'A', base, '恢复文本').status, 'saved');
  assert.equal(writeVideoPublicationRecovery(key, 'wechat', null), true);
  assert.deepEqual(readVideoPublicationRecovery(key), {});
});

test('local-to-project promotion keeps both conflicting drafts and same-tab recovery', t => {
  const project = fixture(t);
  const local = videoPublicationKey(7, 11, null, 'pending');
  assert.equal(save(project, 'A', [], '云端工程的本机文案').status, 'saved');
  assert.equal(save(local, 'B', [], '待保存工程文案').status, 'saved');
  writeVideoPublicationRecovery(local, 'douyin', { draft: draft('待重试文案'), expected: [] });
  promoteVideoPublicationDraft(7, 11, 'pending', 42);
  assert.deepEqual(readVideoPublicationState(project).heads.wechat.map(item => item.draft.body).sort(),
    ['云端工程的本机文案', '待保存工程文案']);
  assert.equal(readVideoPublicationRecovery(project).douyin.draft.body, '待重试文案');
});
