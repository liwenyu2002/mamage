import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildOffsets, transcriptCaptions, videoCaptionSegments } from '../../server/lib/editor_shared/videoTimeline.mjs';
import { collectVideoPublicationEvidence, initialVideoPublicationDraft, videoPublicationText } from '../src/utils/videoPublication.mjs';
import { promoteVideoPublicationDraft, readVideoPublicationDrafts, videoPublicationKey, writeVideoPublicationDraft } from '../src/utils/videoPublicationDraft.mjs';

test('publication uses only used titles and chosen speech, with source and final timecodes', () => {
  const sources = [
    { id: 'one', name: '论坛现场', analysis: { transcript: { segments: [{ text: '未选中的完整转写' }] } } },
    { id: 'unused', name: '未入轨的素材' },
  ];
  const offsets = buildOffsets([
    { kind: 'blank', inPoint: 0, outPoint: 1 },
    { id: 'one-cut', sourceId: 'one', title: '嘉宾访谈', inPoint: 3, outPoint: 5, speed: 2,
      transcriptCue: { start: 3.25, end: 4.25, text: '这是关小容', correctedText: '这是关小融' } },
    { id: 'two-cut', sourceId: 'one', inPoint: 6, outPoint: 7,
      transcriptCue: { start: 5.5, end: 6.5, text: '裁切了一半的原话' } },
  ]);
  const spokenCaptions = transcriptCaptions(offsets);
  const previewCaptions = videoCaptionSegments([{ start: 0, end: 0.8, text: '待确认的成片字幕' }], spokenCaptions, 3);
  const evidence = collectVideoPublicationEvidence({ offsets, sources, spokenCaptions, previewCaptions });
  const draft = initialVideoPublicationDraft(evidence);
  assert.equal(draft.body, '嘉宾访谈\n\n这是关小融');
  assert.deepEqual(draft.references[1], {
    kind: 'quote', text: '这是关小融', original: '这是关小容', clipped: false,
    start: 1.125, end: 1.625, source: '论坛现场', sourceStart: 3.25, sourceEnd: 4.25,
  });
  assert.equal(evidence.some(item => item.kind === 'caption' && item.text === '待确认的成片字幕'), true);
  assert.equal(evidence.some(item => item.clipped && item.text === '裁切了一半的原话'), true);
  assert.doesNotMatch(JSON.stringify(evidence), /未选中|未入轨/);
  assert.equal(videoPublicationText({ ...draft, topics: '#ICAIS ＃校园活动，#ICAIS、现场' }),
    '嘉宾访谈\n\n这是关小融\n\n#ICAIS #校园活动 #现场');
  assert.equal(videoPublicationText(initialVideoPublicationDraft([])), '');
});

test('a Xiaohongshu title comes from the used cut and stays out of copied body and topics', () => {
  const title = { kind: 'title', text: '会议纪实', start: 0, end: 3 };
  const quote = { kind: 'quote', text: '我们到了会场', start: 0.5, end: 1.5 };
  const draft = initialVideoPublicationDraft([title, quote], { separateTitle: true });
  assert.equal(draft.title, title.text);
  assert.deepEqual(draft.references, [title, quote]);
  assert.equal(videoPublicationText({ ...draft, topics: '会议' }), '我们到了会场\n\n#会议');
  assert.equal(initialVideoPublicationDraft([quote], { separateTitle: true }).title, '');
});

test('local and saved drafts isolate user, workspace, project and platform', () => {
  const values = new Map();
  globalThis.localStorage = {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  try {
    const local = videoPublicationKey(7, 11, null, 'draft-x');
    const project = videoPublicationKey(7, 11, 42);
    const draft = { body: '小红书正文', topics: '活动' };
    const publishedDraft = { body: '已存视频号', topics: '' };
    assert.equal(writeVideoPublicationDraft(local, 'xiaohongshu', draft), true);
    assert.equal(writeVideoPublicationDraft(project, 'wechat', publishedDraft), true);
    promoteVideoPublicationDraft(7, 11, 'draft-x', 42);
    assert.deepEqual(readVideoPublicationDrafts(project), { xiaohongshu: draft, wechat: publishedDraft });
    assert.deepEqual(readVideoPublicationDrafts(local), { xiaohongshu: draft }, 'promotion retains the original draft');
    for (const key of [videoPublicationKey(8, 11, 42), videoPublicationKey(7, 12, 42), videoPublicationKey(7, 11, 43),
      videoPublicationKey(7, 11, null, 'draft-y'), videoPublicationKey(null, 11, 42)]) {
      assert.deepEqual(readVideoPublicationDrafts(key), {});
    }
  } finally { delete globalThis.localStorage; }
});
