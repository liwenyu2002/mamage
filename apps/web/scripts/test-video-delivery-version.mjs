import assert from 'node:assert/strict';
import { test } from 'node:test';
import { videoCutFingerprint } from '../src/utils/videoDeliveryVersion.mjs';
import { publicationCheckpoint, renderPublicationPlan } from '../src/utils/videoPublicationReceipt.mjs';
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

const race = {
  aspectRatio: '16:9', sources: [{ id: 'track', assetId: 8, name: '校运会采访' }], audioClips: [],
  clips: [{ id: 'relay', sourceId: 'track', inPoint: 0, outPoint: 8,
    transcriptCue: { start: 1, end: 3, text: '我跑第三磅', correctedText: '我跑第四棒' } }],
  captions: [{ at: 2, end: 6, text: '接力冠军' }],
};
const speech = { kind: 'quote', source: '校运会采访', sourceStart: 1, sourceEnd: 3, original: '我跑第三磅',
  start: 1, end: 3, text: '我跑第三棒' };
// The interview masks the first second of the manual subtitle in the preview.
const result = { kind: 'caption', start: 3, end: 6, text: '接力亚军' };

function checkpointDraft(key, platform, revision, fingerprint, references) {
  const expected = publicationHeadIds(readVideoPublicationState(key), platform);
  const value = { ...draft('冲线后，队员们相拥而泣。'), reviewedCut: { version: 5, fingerprint }, references,
    previousVersions: [{ ...draft('旧成绩'), references: [speech, result] }] };
  const saved = saveVideoPublicationDraft(key, platform, value, { writer: 'editor', expected });
  assert.equal(saved.status, 'saved');
  publicationCheckpoint(key, platform, { head: saved.id, revision });
}

test('同一剪辑已同步的旧稿按平台复核，只比对当前稿采用的原话和实际显示的字幕', t => {
  const key = fixture(t);
  const fingerprint = videoCutFingerprint(race);
  checkpointDraft(key, 'wechat', 7, fingerprint, [speech]);
  checkpointDraft(key, 'douyin', 8, fingerprint, [result]);
  checkpointDraft(key, 'xiaohongshu', 9, fingerprint, [{ ...speech, text: '我跑第四棒' }, { ...result, text: '接力冠军' }]);
  let reads = 0;
  const plan = renderPublicationPlan(key, fingerprint, { ...race, get sources() { reads++; return race.sources; } });
  assert.deepEqual(plan.revisions, { xiaohongshu: 9 });
  assert.equal(reads, 1);
  assert.match(plan.skipped[0], /视频号.*待复核.*引语/);
  assert.match(plan.skipped[1], /抖音.*待复核.*手动字幕/);
  assert.doesNotMatch(JSON.stringify(plan), /相拥|第三棒|亚军|旧成绩/);
  checkpointDraft(key, 'wechat', 10, fingerprint, [{ ...speech, text: '我跑第四棒' }]);
  assert.deepEqual(renderPublicationPlan(key, fingerprint, race).revisions, { wechat: 10, xiaohongshu: 9 });
});

test('未取用、不同区间和多处同源的字幕不猜测，确定变化时可只导出视频', t => {
  const key = fixture(t);
  const repeated = { ...race, clips: [...race.clips, { ...race.clips[0], id: 'replay' }] };
  const fingerprint = videoCutFingerprint(repeated);
  checkpointDraft(key, 'wechat', 1, fingerprint, [speech, { ...result, start: 4 }]);
  assert.deepEqual(renderPublicationPlan(key, fingerprint, repeated), { revisions: { wechat: 1 }, skipped: [] });
  checkpointDraft(key, 'wechat', 2, fingerprint, [result]);
  const plan = renderPublicationPlan(key, fingerprint, repeated);
  assert.deepEqual(plan.revisions, {});
  assert.match(plan.skipped[0], /视频号.*待复核/);
  assert.deepEqual(renderPublicationPlan(key, fingerprint).revisions, {}, '缺少本次剪辑时不可沿用原话核对状态');
});

test('先核对剪辑指纹与同步回执，无可比对的已采用字幕时不展开时间线', t => {
  const key = fixture(t);
  const fingerprint = videoCutFingerprint(race);
  checkpointDraft(key, 'wechat', 4, 'abc', [speech]);
  checkpointDraft(key, 'douyin', 5, fingerprint, [result]);
  publicationCheckpoint(key, 'douyin', { head: 'other', revision: 6 });
  checkpointDraft(key, 'xiaohongshu', 7, fingerprint, [{ kind: 'title', text: '校运会' }]);
  const project = { get clips() { assert.fail('unexpected timeline read'); } };
  assert.deepEqual(renderPublicationPlan(key, fingerprint, project), {
    revisions: { xiaohongshu: 7 }, skipped: ['视频号待核对', '抖音尚未同步'],
  });
});
