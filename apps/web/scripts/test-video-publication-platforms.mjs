import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOffsets, transcriptCaptions, videoCaptionSegments } from '../../server/lib/editor_shared/videoTimeline.mjs';
import { validatePublicationUpdate } from '../../server/lib/video_publications.js';
import { cloudPublicationDraft } from '../src/hooks/videoPublicationPayload.js';
import { collectVideoPublicationEvidence, initialVideoPublicationDraft, videoPublicationText } from '../src/utils/videoPublication.mjs';
import { editVideoPublicationDraft } from '../src/utils/videoPublicationDraft.mjs';
import { appendChapters, applyChapterReview, arrangeEvidence, changedReferences, chapterLine, editFilmingCredit,
  evidenceInPlace, existingChapterLines, filmingCredit,
  pendingChapters, publicationShots, reviewedPublicationDraft, revisedQuoteTexts, selectCover, withCover } from '../src/utils/videoPublicationEdits.mjs';
import { coverFor, coverMatches, publicationHandoff } from '../src/utils/videoPublicationHandoff.mjs';
import { videoCutFingerprint } from '../src/utils/videoDeliveryVersion.mjs';
import { videoSourceIdentity } from '../src/utils/videoSourceIdentity.mjs';

const sources = [{ id: 'a', name: '采访原片' }, { id: 'b', name: '未上轨的片子' }];
const offsets = buildOffsets([
  { kind: 'blank', duration: 1 },
  { id: 'intro', sourceId: 'a', title: '校园开放日', inPoint: 3, outPoint: 7, speed: 2,
    transcriptCue: { start: 3.25, end: 4.25, text: '有朋自远方莱', correctedText: '有朋自远方来' } },
  { id: 'end', sourceId: 'a', title: '机器人社团', inPoint: 8, outPoint: 10, transition: 'fade',
    transcriptCue: { start: 7, end: 9, text: '只剩后半句' } },
]);
const spokenCaptions = transcriptCaptions(offsets);
const previewCaptions = videoCaptionSegments([{ at: 2, end: 2.5, text: '实验室开放' }], spokenCaptions, 4.65);
const evidence = collectVideoPublicationEvidence({ offsets, sources, spokenCaptions, previewCaptions });
const [title, quote, caption, club, clipped] = evidence;
const cut = { version: 5, fingerprint: 'abc' };
const initial = initialVideoPublicationDraft(evidence);

test('视频号按校对稿整理引语，抖音独立移动首尾，保护手改段落和来源', () => {
  const wechat = arrangeEvidence(initial, quote, 'quote');
  assert.equal(wechat.body, '校园开放日\n\n“有朋自远方来”');
  assert.deepEqual(wechat.references, initial.references);
  assert.equal(arrangeEvidence(wechat, quote, 'quote'), null);
  const douyin = arrangeEvidence(initial, quote, 'lead');
  assert.equal(douyin.body, '有朋自远方来\n\n校园开放日');
  assert.deepEqual(arrangeEvidence(douyin, quote, 'end'), { body: initial.body, references: initial.references });
  const handwritten = { ...initial, body: '今天实验室开放。  \n社团的同学来啦！' };
  const withCaption = arrangeEvidence(handwritten, caption, 'lead');
  assert.equal(withCaption.body, caption.text + '\n\n' + handwritten.body);
  assert.deepEqual(withCaption.references, [title, quote, caption]);
  assert.equal(arrangeEvidence(initial, clipped, 'lead'), null);
  assert.equal(arrangeEvidence(initial, clipped, 'quote'), null);
});

test('视频号原位整理多行校对稿，抖音整段移动首尾，重复操作不再入稿', () => {
  const speech = { ...quote, original: '欢迎校有回家', text: '欢迎\n校友回家' };
  const draft = initialVideoPublicationDraft([title, speech]);
  const wechat = arrangeEvidence(draft, speech, 'quote');
  assert.equal(wechat.body, '校园开放日\n\n“欢迎\n校友回家”');
  assert.deepEqual(wechat.references, [title, speech]);
  assert.equal(evidenceInPlace(wechat.body, speech.text, 'quote'), true);
  assert.equal(arrangeEvidence(wechat, speech, 'quote'), null);
  assert.equal(arrangeEvidence(wechat, { ...speech, text: '“欢迎\n校友回家”' }, 'quote'), null);

  const lead = arrangeEvidence(draft, speech, 'lead');
  assert.equal(lead.body, '欢迎\n校友回家\n\n校园开放日');
  assert.equal(evidenceInPlace(lead.body, speech.text, 'lead'), true);
  assert.equal(evidenceInPlace(lead.body, speech.text, 'end'), false);
  assert.equal(arrangeEvidence(lead, speech, 'lead'), null);
  const end = arrangeEvidence(lead, speech, 'end');
  assert.deepEqual(end, { body: draft.body, references: draft.references });
  assert.equal(evidenceInPlace(end.body, speech.text, 'end'), true);
  assert.equal(arrangeEvidence(end, speech, 'end'), null);
});

test('多行素材只匹配完整原文，保留空行、换行符和手写段落', () => {
  const speech = { ...quote, text: '欢迎\n\n校友回家' };
  const draft = { body: '导语  \r\n\r\n欢迎\r\n\r\n校友回家\r\n\r\n尾注', references: [speech] };
  const quoted = arrangeEvidence(draft, speech, 'quote');
  assert.equal(quoted.body, '导语  \r\n\r\n“欢迎\r\n\r\n校友回家”\r\n\r\n尾注');
  assert.equal(arrangeEvidence(quoted, speech, 'quote'), null);
  const lead = arrangeEvidence(draft, speech, 'lead');
  assert.equal(lead.body, '欢迎\r\n\r\n校友回家\r\n\r\n导语  \r\n\r\n尾注');
  assert.equal(arrangeEvidence(lead, speech, 'end').body, '导语  \r\n\r\n尾注\r\n\r\n欢迎\r\n\r\n校友回家');
  for (const body of ['老师说欢迎\n\n校友回家', '欢迎\n\n校友回家！', '欢迎\n\n同学回家']) {
    assert.equal(arrangeEvidence({ body }, speech, 'quote').body, body + '\n\n“欢迎\n\n校友回家”');
    assert.equal(arrangeEvidence({ body }, speech, 'lead').body, speech.text + '\n\n' + body);
  }
});

test('小红书按成片时间追加校对稿和字幕，同一行不重复，改剪后定位旧出处', () => {
  const draft = { ...initialVideoPublicationDraft(evidence, { separateTitle: true }), body: '手记  ', topics: '社团 #社团' };
  const chapters = appendChapters(draft, [club, caption, quote, clipped, caption]);
  assert.equal(chapters.body, '手记  \n\n00:01.125  有朋自远方来\n00:02  实验室开放\n00:02.650  机器人社团');
  assert.equal(videoPublicationText({ ...draft, ...chapters }), chapters.body + '\n\n#社团');
  assert.equal(appendChapters(chapters, [quote, caption]), null);
  assert.deepEqual(chapters.references, [title, quote, caption, club]);
  assert.deepEqual(changedReferences(chapters.references, [title, quote, club, { ...caption, start: 1.8 }]), [caption]);
});

test('小红书勾选与追加按完整多行目录去重，手改或删除后可重新选择', () => {
  const speech = { ...quote, text: '欢迎\n校友回家' };
  const firstLine = { ...caption, start: speech.start, text: '欢迎' };
  const items = [speech, firstLine, club];
  const draft = appendChapters({ body: '校庆手记' }, [speech]);
  assert.equal(draft.body, '校庆手记\n\n00:01.125  欢迎\n校友回家');
  for (const body of [draft.body, draft.body.replaceAll('\n', '\r\n'), draft.body.replaceAll('\n', '\r')]) {
    const saved = { ...draft, body };
    const existing = existingChapterLines(saved, items);
    assert.equal(existing.has(chapterLine(speech)), true);
    assert.equal(existing.has(chapterLine(firstLine)), false);
    assert.equal(appendChapters(saved, [speech], items), null);
    assert.equal(appendChapters(saved, [speech, club], items).body, body + '\n\n00:02.650  机器人社团');
  }
  for (const body of ['校庆手记', draft.body + '！', draft.body.replace('校友', '同学')]) {
    const edited = { ...draft, body };
    assert.equal(existingChapterLines(edited, items).has(chapterLine(speech)), false);
    assert.equal(appendChapters(edited, [speech], items).body, body + '\n\n00:01.125  欢迎\n校友回家');
  }
});

function pendingFor(draft, current) {
  return pendingChapters(draft.body, changedReferences(draft.references, current), current);
}

test('同句换位按原片和原始区间找回零秒原话，不能用占位的同文字幕或另一人代替', () => {
  const first = { ...quote, start: 0, end: 2 };
  const moved = { ...first, start: 2, end: 4 };
  const draft = appendChapters({ body: '' }, [first]);
  for (const other of [{ ...first, source: '乙采访' }, { ...first, sourceStart: 7, sourceEnd: 8 },
    { ...caption, start: 0, text: first.text }]) {
    const pending = pendingFor(draft, [other, moved]);
    assert.deepEqual(pending.map(row => row.next), [moved]);
    const patch = applyChapterReview(draft, pending, 'retime');
    assert.equal(patch.body, '00:02  有朋自远方来');
    assert.deepEqual(pendingFor(patch, [other, moved]), []);
    assert.deepEqual(pendingFor(draft, [other]).map(row => row.next), [null]);
  }
  assert.deepEqual(pendingFor(draft, [{ ...first, end: 1 }]), []);
});

test('同句互换已有目录、同源多处和旧稿缺少原片区间须手工核对', () => {
  const a = { ...quote, start: 0, end: 2 };
  const b = { ...quote, source: '乙采访', start: 2, end: 4 };
  const legacy = { kind: 'quote', text: a.text, start: 0, end: 2 };
  for (const [before, after] of [
    [[a, b], [{ ...b, start: 0, end: 2 }, { ...a, start: 2, end: 4 }]],
    [[a], [{ ...a, start: 2, end: 4 }, { ...a, start: 4, end: 6 }]],
    [[a, { ...a, start: 2, end: 4 }], [{ ...a, start: 4, end: 6 }]],
    [[legacy], [{ ...legacy, start: 2, end: 4 }]],
  ]) {
    const draft = appendChapters({ body: '' }, before);
    const pending = pendingFor(draft, after);
    assert.deepEqual(pending.map(row => row.next), before.map(() => null));
    assert.equal(applyChapterReview(draft, pending, 'retime'), null);
    assert.equal(applyChapterReview(draft, pending, 'untimed').body, before.map(item => item.text).join('\n'));
  }
});

test('旧稿多行字幕和校对稿整体去重、跨小时改时，保留空行、换行符和手改内容', () => {
  for (const item of [caption, quote]) {
    const old = { ...item, start: 0, end: 1, text: '第一行\n\n第二行' };
    const moved = { ...old, start: 3600.125, end: 3601 };
    const draft = { body: '手记  \r\n\r\n00:00  第一行\r\n\r\n第二行\r\n00:02.650  机器人社团\r\n\r\n尾注',
      references: [old, club] };
    assert.equal(appendChapters(draft, [old]), null);
    const pending = pendingFor(draft, [club, moved]);
    assert.deepEqual(pending.map(row => row.next), [moved]);
    const patch = applyChapterReview(draft, pending, 'retime');
    assert.equal(patch.body, '手记  \r\n\r\n00:02.650  机器人社团\r\n01:00:00.125  第一行\r\n\r\n第二行\r\n\r\n尾注');
    assert.equal(appendChapters(patch, [moved, moved]), null);
    assert.deepEqual(pendingFor(patch, [club, moved]), []);
    const reselected = appendChapters(draft, [moved, moved]);
    const merged = applyChapterReview(reselected, pendingFor(reselected, [club, moved]), 'retime');
    assert.equal(merged.body, '手记  \r\n\r\n00:02.650  机器人社团\r\n\r\n尾注\n\n01:00:00.125  第一行\n\n第二行');
    assert.deepEqual(merged.references, [old, club, moved]);
    const changed = pendingFor(draft, [club, { ...moved, text: '新字幕' }]);
    assert.equal(applyChapterReview(draft, changed, 'untimed').body, draft.body.replace('00:00  ', ''));
    assert.deepEqual(pendingFor({ ...draft, body: draft.body.replace('第二行', '手改') }, [club, moved]), []);
  }
});

test('改剪后只拦正文仍在用的旧目录，批量更新唯一匹配的时间并保留旧版和手改段落', () => {
  const draft = { ...appendChapters({ body: '采访手记  ' }, [caption, club]), reviewedCut: cut, topics: '社团' };
  draft.body = draft.body.replaceAll('\n', '\r\n') + '\r\n\r\n手写 00:02  实验室开放';
  const moved = { ...caption, start: 3.125, end: 4 };
  const current = [club, moved];
  const pending = pendingFor(draft, current);
  assert.equal(pending.length, 1);
  const patch = applyChapterReview(draft, pending, 'retime');
  const edited = editVideoPublicationDraft(draft, patch, { version: 6, fingerprint: 'def' });
  assert.equal(edited.body, '采访手记  \r\n\r\n00:02.650  机器人社团\r\n00:03.125  实验室开放\r\n\r\n手写 00:02  实验室开放');
  assert.deepEqual(edited.references, [caption, club, moved]);
  assert.equal(edited.topics, draft.topics);
  assert.equal(edited.reviewedCut, undefined);
  assert.deepEqual(edited.previousVersions, [draft]);
  assert.deepEqual(pendingFor(edited, current), []);
  assert.equal(applyChapterReview(edited, pending, 'retime'), null);
});

test('改字、同文多处、原话裁切或更换原片不猜时间，可批量只去旧时间', () => {
  const draft = appendChapters({ body: '手记' }, [quote, caption, club]);
  const current = [{ ...caption, text: '已更正' }, { ...club, start: 0 }, { ...club, start: 1 },
    { ...quote, clipped: true }, { ...quote, source: '另一场采访', start: 0 }];
  const pending = pendingFor(draft, current);
  assert.equal(pending.length, 3);
  assert.equal(applyChapterReview(draft, pending, 'retime'), null);
  const patch = applyChapterReview(draft, pending, 'untimed');
  assert.equal(patch.body, '手记\n\n有朋自远方来\n实验室开放\n机器人社团');
  assert.deepEqual(patch.references, draft.references);
  assert.deepEqual(pendingFor(patch, current), []);
});

test('结束时间变化、已删除和手改的目录、正文引语与无出处时间码不要求重录', () => {
  const draft = appendChapters({ body: '00:01  手写\n“有朋自远方来”', references: [quote] }, [caption]);
  assert.deepEqual(pendingFor(draft, [{ ...caption, end: 3 }]), []);
  assert.deepEqual(pendingFor({ ...draft, body: draft.body + '（编辑备注）' }, []), []);
  assert.deepEqual(pendingFor({ ...draft, body: '00:01  手写\n“有朋自远方来”' }, []), []);
  const moved = { ...caption, start: 0 };
  const reselected = appendChapters(draft, [moved]);
  const patch = applyChapterReview(reselected, pendingFor(reselected, [moved]), 'retime');
  assert.equal(patch.body.match(/00:00  实验室开放/g).length, 1);
  assert.doesNotMatch(patch.body, /00:02  实验室开放/);
});

test('混合改剪时只替换可核实的原话时间，不跨手写段落，也不把封面或来稿当目录', () => {
  const cover = selectCover(publicationShots(offsets, sources)[0], 1500, '看片', cut);
  const manuscript = { kind: 'manuscript', text: '来稿', start: 5 };
  const moved = { ...quote, start: 0, end: 0.5 };
  const current = [moved, { ...quote, source: '同名采访', start: 1 }, { ...club, text: '新社团' }];
  const draft = { body: '00:02.650  机器人社团\n手写  \n00:01.125  有朋自远方来\n00:01.500  看片\n00:05  来稿',
    references: [club, quote, quote, cover, manuscript] };
  const pending = pendingFor(draft, current);
  assert.equal(pending.length, 2);
  const patch = applyChapterReview(draft, pending, 'retime');
  assert.equal(patch.body, '00:02.650  机器人社团\n手写  \n00:00  有朋自远方来\n00:01.500  看片\n00:05  来稿');
  assert.equal(coverFor(patch), cover);
  assert.equal(pendingFor(patch, current).length, 1);
  assert.equal(appendChapters({ ...patch, body: patch.body.replaceAll('\n', '\r\n') }, [moved]), null);
});

test('封面排除留白和转场，变速后原片定位、独立封面字及审核状态经过现有同步协议往返', () => {
  const shots = publicationShots(offsets, sources);
  assert.deepEqual(shots.map(({ first, last }) => [first, last]), [[1000, 2649], [3000, 4649]]);
  const cover = selectCover(shots[0], 1500, '来实验室看一看', cut);
  assert.equal(cover.sourceStart, 4);
  const approved = { ...initial, reviewedCut: cut };
  const changed = editVideoPublicationDraft(approved, { references: withCover(initial.references, cover) }, cut);
  assert.equal(changed.reviewedCut, undefined);
  const checked = { ...changed, reviewedCut: cut };
  const payload = cloudPublicationDraft(checked);
  const stored = JSON.parse(validatePublicationUpdate('wechat', { expectedRevision: 0, draft: payload }).draftJson);
  assert.deepEqual(coverFor(stored), cover);
  assert.equal(coverMatches(coverFor(stored), cut), true);
  assert.equal(coverMatches(coverFor(stored), { fingerprint: 'bc' }), false);
  assert.equal(videoPublicationText(stored), initial.body);
  const replaced = withCover(stored.references, selectCover(shots[1], 2650, '新封面', cut));
  assert.equal(replaced.at(-1).start, 3);
  assert.equal(replaced.length, stored.references.length);
  assert.deepEqual(withCover(replaced, null), initial.references);
});

test('交接单只含当前平台本版内容，保留原转录、时间和裁切提示，区分复制正文与核稿资料', () => {
  const cover = selectCover(publicationShots(offsets, sources)[0], 1500, '封面字', cut);
  const draft = { ...initial, title: '现场速递', reviewedCut: cut, previousVersions: [{ body: '旧文案' }],
    references: [...initial.references, clipped, cover, { kind: 'manuscript', text: '报道正文', sourceTitle: '来稿',
      sourceUrl: 'https://example.invalid/report' }] };
  const text = publicationHandoff('douyin', draft, '导出时的剪辑 v5', cut);
  assert.match(text, /抖音 · 导出时的剪辑 v5 · 已核对本版/);
  assert.match(text, /成片 00:01\.500 · 校园开放日 · 原片《采访原片》 00:04\.000 · 封面字「封面字」/);
  assert.match(text, /成片 00:01\.125–00:01\.625 .*原片《采访原片》 00:03\.250–00:04\.250/);
  assert.match(text, /原转录 · 有朋自远方莱\n校对稿 · 有朋自远方来/);
  assert.match(text, /成片 00:02\.650–00:03\.650 .*原片《采访原片》 00:07\.000–00:09\.000（含裁掉的部分）/);
  assert.match(text, /原话有裁切/);
  assert.doesNotMatch(text, /旧文案|未上轨|example.invalid/);
  assert.match(publicationHandoff('douyin', draft, '当前剪辑 v6', { fingerprint: 'def' }), /待复核[\s\S]*旧版选帧/);
});

test('再次校订后交接单只标出受影响的引语，重新确认剪辑仍保留手改正文和取用时的证据', () => {
  const other = { ...quote, source: '另一位同学采访', start: 2, end: 2.5 };
  const draft = { body: '同学们用这句古语欢迎来宾。', topics: '开放日', reviewedCut: cut,
    references: [quote, other], previousVersions: [initial] };
  const saved = structuredClone(draft);
  const revisions = revisedQuoteTexts(draft.references, [other, { ...quote, text: '有朋自远方来，不亦乐乎？' }]);
  for (const platform of ['wechat', 'douyin', 'xiaohongshu']) {
    const sheet = publicationHandoff(platform, draft, '当前剪辑 v5', cut, revisions);
    assert.match(sheet, /文案待复核 · 字幕已改，请核对引语/);
    assert.doesNotMatch(sheet, /已核对本版文案/);
    assert.match(sheet, /同学们用这句古语欢迎来宾。\n\n#开放日\n\n【核稿用/);
    assert.match(sheet, /原转录 · 有朋自远方莱\n校对稿 · 有朋自远方来\n本次校订 · 有朋自远方来，不亦乐乎？\n\n成片/);
    assert.match(sheet, /原片《另一位同学采访》[^\n]*\n原转录 · 有朋自远方莱\n校对稿 · 有朋自远方来$/);
    assert.equal(sheet.match(/本次校订 · /g)?.length, 1);
  }
  assert.deepEqual(draft, saved);
});

test('首次校订保留原转录，字幕未变或导出历史快照时交接单原样输出', () => {
  const original = { ...quote, text: quote.original };
  const draft = { body: '开放日手记', topics: '', references: [original], reviewedCut: cut };
  const snapshot = publicationHandoff('wechat', draft, '导出时的剪辑 v5', cut);
  const revisions = revisedQuoteTexts(draft.references, [quote]);
  const sheet = publicationHandoff('wechat', draft, '当前剪辑 v6', { fingerprint: 'def' }, revisions);
  assert.match(sheet, /文案待复核 · 字幕已改，请核对引语/);
  assert.match(sheet, /原转录 · 有朋自远方莱\n本次校订 · 有朋自远方来$/);
  assert.doesNotMatch(snapshot, /字幕已改|本次校订|有朋自远方来/);
  const unchanged = revisedQuoteTexts(draft.references, [{ ...original }]);
  assert.equal(publicationHandoff('wechat', draft, '导出时的剪辑 v5', cut, unchanged), snapshot);
  assert.equal(publicationHandoff('wechat', draft, '导出时的剪辑 v5', cut), snapshot);
});

test('校运会只采用手动字幕，改成绩后即使重新核对剪辑，交接单也须指出旧成绩', () => {
  const race = buildOffsets([{ id: 'race', sourceId: 'a', title: '校运会接力', inPoint: 0, outPoint: 8 }]);
  const scene = result => collectVideoPublicationEvidence({
    offsets: race, sources, spokenCaptions: [],
    previewCaptions: videoCaptionSegments([{ at: 5, end: 7, text: result }], [], 8),
  });
  const before = scene('男子接力获亚军');
  const after = scene('男子接力获冠军');
  const draft = initialVideoPublicationDraft(before);
  const adopted = editVideoPublicationDraft(draft, arrangeEvidence(draft, before[1], 'lead'), cut);
  const final = { ...adopted, body: '冲线后，队员们相拥而泣。\n\n' + adopted.body, reviewedCut: cut };
  const restored = JSON.parse(validatePublicationUpdate('wechat', {
    expectedRevision: 0, draft: cloudPublicationDraft(final),
  }).draftJson);
  const revisions = revisedQuoteTexts(restored.references, after);
  const sheet = publicationHandoff('wechat', restored, '当前剪辑 v5', cut, revisions);
  assert.match(sheet, /文案待复核.*字幕/);
  assert.doesNotMatch(sheet, /已核对本版文案|核对引语/);
  assert.match(sheet, /预览字幕\n男子接力获亚军\n本次校订 · 男子接力获冠军/);
  assert.equal(videoPublicationText(restored), '冲线后，队员们相拥而泣。\n\n男子接力获亚军\n\n校运会接力');
  assert.deepEqual(restored.references, adopted.references);
  assert.equal(revisedQuoteTexts(draft.references, after).size, 0);
  assert.equal(reviewedPublicationDraft(restored, cut, after, false), null);
  assert.equal(reviewedPublicationDraft(draft, cut, after, false).reviewedCut, cut);
});

test('手动字幕仅匹配已取用的唯一完整时段，不串用相邻片段、同刻原话或未取用的同文素材', () => {
  const used = { kind: 'caption', start: 0, end: 2, text: '第三棒\n交接' };
  const next = { ...used, text: '第四棒\n冲线' };
  const other = { ...next, start: 2, end: 4 };
  const speech = { ...quote, start: 0, end: 2 };
  for (const items of [[other], [speech], [used, other], [next, used], [{ ...next, end: 3 }],
    [{ ...used, text: '第三棒\r\n交接' }]]) {
    assert.equal(revisedQuoteTexts([used], items).size, 0);
  }
  for (const invalid of [{ start: -1 }, { end: 0 }, { end: undefined }]) {
    assert.equal(revisedQuoteTexts([{ ...used, ...invalid }], [{ ...next, ...invalid }]).size, 0);
  }
  const revisions = revisedQuoteTexts([used, speech], [next, other, { ...speech, text: '我听见了加油声。' }]);
  assert.equal(revisions.get(used), next.text);
  assert.equal(revisions.get(speech), '我听见了加油声。');
});

test('明确复核后只更新已采用的字幕和原话出处，移位跟随原片，手稿和历史原样保留', () => {
  const interview = { ...quote, original: '我跑的是第三磅', text: '我跑的是第三棒' };
  const result = { ...caption, text: '接力亚军' };
  const previous = { body: '比赛预告', topics: '' };
  const draft = { title: '校运会', body: '冲线后，队友们抱在了一起。', topics: '接力',
    references: [interview, result, title], previousVersions: [previous] };
  const moved = { ...interview, start: 3, end: 3.5, text: '我跑的是第四棒' };
  const gold = { ...result, text: '接力冠军' };
  const current = [gold, moved, title, club];
  assert.equal(reviewedPublicationDraft(draft, cut, current, false), null);
  const checked = reviewedPublicationDraft(draft, cut, current, true);
  assert.deepEqual(checked.references, [moved, gold, title]);
  assert.equal(checked.title, draft.title);
  assert.equal(videoPublicationText(checked), '冲线后，队友们抱在了一起。\n\n#接力');
  assert.deepEqual(checked.previousVersions, [previous, { title: '校运会', body: draft.body, topics: '接力',
    references: [interview, result, title] }]);
  assert.equal(checked.previousVersions[1].references[0].text, '我跑的是第三棒');
  const sheet = publicationHandoff('wechat', checked, '当前剪辑 v5', cut, revisedQuoteTexts(checked.references, current));
  assert.match(sheet, /已核对本版文案[\s\S]*成片 00:03\.000–00:03\.500[\s\S]*原转录 · 我跑的是第三磅\n校对稿 · 我跑的是第四棒/);
  assert.doesNotMatch(sheet, /字幕已改|接力亚军|第三棒|比赛预告/);
  assert.equal(reviewedPublicationDraft(checked, cut, [moved, { ...gold, text: '接力破纪录' }], false), null);
});

test('旧交接记录保留零起点，缺失、倒置的时间和无法比对的选帧不作推断', () => {
  const cover = selectCover(publicationShots(offsets, sources)[0], 1500, '', cut);
  const draft = { body: '手记', topics: '', references: [
    { ...cover, sourceStart: undefined, sourceEnd: undefined },
    { kind: 'quote', start: 0, end: 1, text: '取用的文字' },
    { kind: 'caption', start: 3, end: 2, text: '时间存疑' },
    { kind: 'title', start: 3600.125, text: '仅有起点' },
  ] };
  const stored = JSON.parse(validatePublicationUpdate('wechat', { expectedRevision: 0, draft }).draftJson);
  const text = publicationHandoff('wechat', stored, '导出时的文案', stored.reviewedCut);
  assert.match(text, /待复核[\s\S]*选帧版本待核对/);
  assert.match(text, /成片 00:01\.500 · 校园开放日 · 原片《采访原片》 时间待核对/);
  assert.match(text, /成片 00:00\.000–00:01\.000 · 口播记录（缺原转录） · 原片 时间待核对\n取用文本 · 取用的文字/);
  assert.match(text, /成片 时间待核对 · 预览字幕/);
  assert.match(text, /成片 01:00:00\.125–待核对/);
  assert.doesNotMatch(text, /旧版选帧|原片 00:00|已选原话|原转录 ·|校对稿|【标题】|封面字/);
  const unversioned = selectCover(publicationShots(offsets, sources)[0], 1500, '', {});
  assert.match(publicationHandoff('wechat', { ...draft, references: [unversioned] }, '当前剪辑 v5', cut), /选帧版本待核对/);
});

test('手改笔记与旧导出各用自己的标题和封面，文案核对不代表字幕已审', () => {
  const cover = selectCover(publicationShots(offsets, sources)[0], 1500, '走进实验室', cut);
  const saved = { title: '校园开放日', body: '实验室开放', topics: '校园', reviewedCut: cut,
    references: [title, caption, { ...quote, original: '  有朋自远方来  ' }, cover] };
  const edited = editVideoPublicationDraft(saved, { title: '校园手记', body: '参观手记',
    references: withCover(saved.references, { ...cover, text: '手改封面' }) }, cut);
  const text = publicationHandoff('xiaohongshu', edited, '当前剪辑 v5', cut);
  assert.match(text, /待复核\n\n【笔记标题】\n校园手记\n\n【笔记正文与话题】\n参观手记\n\n#校园/);
  assert.match(text, /封面字「手改封面」[\s\S]*【核稿用[^】]*】[\s\S]*预览字幕\n实验室开放/);
  assert.doesNotMatch(text, /走进实验室|已核对本版|校对稿/);
  const old = publicationHandoff('xiaohongshu', saved, '导出时的剪辑 v5', saved.reviewedCut);
  assert.match(old, /已核对本版文案\n\n【笔记标题】\n校园开放日/);
  assert.match(old, /封面字「走进实验室」/);
  assert.match(old, /请在导出成片中核对字幕/);
  assert.doesNotMatch(old, /手改封面|校园手记|参观手记|校对稿/);
});

test('同一原片改剪并重新核对后，随片快照仍保留导出时的标题、双时间码和原话', () => {
  const approved = { ...initialVideoPublicationDraft(evidence, { separateTitle: true }), reviewedCut: cut };
  const { draftJson } = validatePublicationUpdate('xiaohongshu', {
    expectedRevision: 0, draft: cloudPublicationDraft(approved),
  });
  const before = publicationHandoff('xiaohongshu', approved, '导出时的剪辑 v5', cut);

  const recut = { version: 6, fingerprint: 'def' };
  const nextOffsets = buildOffsets([
    { kind: 'blank', duration: 4 },
    { id: 'intro', sourceId: 'a', title: '社团招新', inPoint: 8, outPoint: 12,
      transcriptCue: { start: 8.5, end: 9.75, text: '欢迎报明', correctedText: '欢迎报名' } },
  ]);
  const nextEvidence = collectVideoPublicationEvidence({
    offsets: nextOffsets, sources, spokenCaptions: transcriptCaptions(nextOffsets), previewCaptions: [],
  });
  const edited = editVideoPublicationDraft(approved, initialVideoPublicationDraft(nextEvidence, { separateTitle: true }), recut);
  assert.equal(edited.reviewedCut, undefined);
  const current = publicationHandoff('xiaohongshu', { ...edited, reviewedCut: recut }, '当前剪辑 v6', recut);
  assert.match(current, /【笔记标题】\n社团招新/);
  assert.match(current, /成片 00:04\.500–00:05\.750 .*原片《采访原片》 00:08\.500–00:09\.750/);
  assert.match(current, /原转录 · 欢迎报明\n校对稿 · 欢迎报名/);
  assert.doesNotMatch(current, /校园开放日|有朋自远方|00:01\.125|00:03\.250/);

  const snapshot = JSON.parse(draftJson);
  assert.deepEqual(snapshot.reviewedCut, cut);
  const old = publicationHandoff('xiaohongshu', snapshot, '导出时的剪辑 v5', snapshot.reviewedCut);
  assert.equal(old, before);
  assert.match(old, /导出时的剪辑 v5 · 已核对本版文案\n\n【笔记标题】\n校园开放日/);
  assert.match(old, /成片 00:01\.125–00:01\.625 .*原片《采访原片》 00:03\.250–00:04\.250/);
  assert.match(old, /原转录 · 有朋自远方莱\n校对稿 · 有朋自远方来/);
  assert.doesNotMatch(old, /v6|社团招新|欢迎报|00:04\.500|00:08\.500/);
});

test('视频号摄制署名编辑保留已有分段、后续选段和手写署名', () => {
  const original = '手写导语  \n\n摄影 王同学';
  const credit = editFilmingCredit(original, '校融媒体中心');
  assert.equal(filmingCredit(credit), '校融媒体中心');
  const updated = editFilmingCredit(credit + '\n\n后续选段', '记者团');
  assert.equal(updated, original + '\n\n摄制｜记者团\n\n后续选段');
  assert.equal(editFilmingCredit(updated, ''), original + '\n\n后续选段');
});

test('原片本地预览地址只供选帧，不能传入交接记录', () => {
  const local = publicationShots(offsets, [{ ...sources[0], url: 'blob:local-film' }])[0];
  const remote = publicationShots(offsets, [{ ...sources[0], url: 'https://example.invalid/video' }])[0];
  assert.equal(local.localPreview, 'blob:local-film');
  assert.equal(remote.localPreview, null);
  assert.doesNotMatch(JSON.stringify(selectCover(local, 1500, '拍摄现场', cut)), /blob:|local-film/);
});

test('重连同名异片须重选封面，完整摘要相同的原片改名后仍可沿用', () => {
  const project = { aspectRatio: '16:9', clips: [{ id: 'intro', sourceId: 'a', inPoint: 0, outPoint: 12 }],
    audioClips: [], captions: [] };
  const local = { id: 'a', name: '校园.mp4', origin: 'local', size: 1024, fileModifiedAt: 123 };
  const cutFor = source => ({ fingerprint: videoCutFingerprint({ ...project, sources: [source] }) });
  const coverAt = source => selectCover(publicationShots(buildOffsets(project.clips), [source])[0], 500, '迎新', cutFor(source));
  const original = { ...local, fileFingerprint: 'sha256:' + '1'.repeat(64) };
  const cover = coverAt(original);
  assert.equal(coverMatches(cover, cutFor({ ...local, fileFingerprint: 'sha256:' + '2'.repeat(64) })), false);
  assert.equal(coverMatches(cover, cutFor({ ...original, name: '重命名.mp4', fileModifiedAt: 456 })), true);
  assert.equal(coverMatches(cover, cutFor(local)), false);
  assert.doesNotMatch(JSON.stringify(cover), /sha256:/);

  // Matching name, size and timestamp alone cannot confirm a reconnection.
  const unknown = coverAt(local);
  const reconnected = { ...local };
  assert.equal(coverMatches(unknown, cutFor(reconnected)), false);
  assert.equal(coverMatches(coverAt(reconnected), cutFor(reconnected)), true);
});

test('大文件不读整片，上传进度和平台切换保留本次选帧，恢复或重连须重新核对', async () => {
  let reads = 0;
  class LargeFile extends File {
    get size() { return 5 * 1024 ** 3; }
    arrayBuffer() { reads++; throw new Error('unexpected read'); }
  }
  async function importSource() {
    const file = new LargeFile([], '校园.mp4', { lastModified: 123 });
    return { id: 'a', origin: 'local', name: file.name, size: file.size, url: 'blob:preview', ...await videoSourceIdentity(file) };
  }
  // The editor spreads the source on progress and strips the blob URL from the draft.
  const cutFor = source => ({ fingerprint: videoCutFingerprint({
    aspectRatio: '16:9', clips: offsets.map(item => item.clip), audioClips: [], captions: [],
    sources: [{ ...source, url: '', offline: true }],
  }) });
  const source = await importSource();
  const reviewedCut = cutFor(source);
  const cover = selectCover(publicationShots(offsets, [source])[0], 1500, '迎新', reviewedCut);
  const draft = { ...initial, references: withCover(initial.references, cover), reviewedCut };
  for (const [platform, uploadProgress] of [['wechat', 5], ['douyin', 40], ['xiaohongshu', 99]]) {
    const next = cutFor({ ...source, uploadProgress, uploadPhase: 'uploading' });
    assert.equal(coverMatches(cover, next), true);
    const sheet = publicationHandoff(platform, draft, '本机剪辑', next);
    assert.match(sheet, /已核对本版文案/);
    assert.doesNotMatch(sheet, /旧版选帧|blob:preview/);
  }
  const restored = JSON.parse(JSON.stringify(source));
  assert.deepEqual(Object.keys(restored).sort(), ['fileModifiedAt', 'id', 'name', 'origin', 'size', 'url']);
  assert.equal(coverMatches(cover, cutFor(restored)), false);
  assert.equal(coverMatches(cover, cutFor(await importSource())), false);
  const metadata = await videoSourceIdentity({ size: 8 * 1024 ** 2 + 1, lastModified: 123, arrayBuffer() { reads++; } });
  assert.deepEqual(metadata, { fileModifiedAt: 123 });
  assert.equal(reads, 0);
});

test('小文件只在导入时读一次，摘要读取失败也能在本次上传期间核对封面', async () => {
  for (const fail of [false, true]) {
    let reads = 0;
    const file = new File(['mock video'], '现场.mp4');
    file.arrayBuffer = () => {
      reads++;
      if (fail) throw new Error('read failed');
      return Blob.prototype.arrayBuffer.call(file);
    };
    const source = { ...sources[0], ...await videoSourceIdentity(file) };
    assert.equal(Boolean(source.fileFingerprint), !fail);
    const fingerprint = uploadProgress => videoCutFingerprint({ aspectRatio: '16:9',
      clips: offsets.map(item => item.clip), audioClips: [], captions: [], sources: [{ ...source, uploadProgress }] });
    const first = fingerprint(0);
    for (let progress = 1; progress <= 100; progress++) assert.equal(fingerprint(progress), first);
    assert.equal(reads, 1);
  }
});

test('已上传和图库素材沿用旧剪辑指纹，历史快照不依赖本机文件信息', () => {
  const source = { id: 'a', name: '校园.mp4', origin: 'local', fileFingerprint: 'sha256:' + '1'.repeat(64) };
  const fingerprint = identity => videoCutFingerprint({ aspectRatio: '16:9',
    clips: [{ id: 'intro', sourceId: 'a', inPoint: 0, outPoint: 12 }], audioClips: [], captions: [],
    sources: [{ ...source, ...identity }] });
  // Recorded before local file identity was included in the comparison.
  assert.equal(fingerprint({ assetId: '7' }), 'a4697898c41d2931');
  assert.equal(fingerprint({ asset_id: '7' }), 'a4697898c41d2931');
  assert.equal(fingerprint({ productionPhotoId: '8' }), '65230c8ae512c92d');
  const legacy = { kind: 'title', text: '迎新', start: 1, end: 1, sourceVersion: '封面选帧 · a8d4dbb1b498bbbf' };
  assert.equal(coverMatches(legacy, { fingerprint: 'a8d4dbb1b498bbbf' }), true);
  assert.equal(coverMatches(legacy, { fingerprint: fingerprint({}) }), false);
  const snapshot = { body: '旧稿', topics: '', references: [legacy], reviewedCut: { version: 3, fingerprint: 'a8d4dbb1b498bbbf' } };
  const old = publicationHandoff('wechat', snapshot, '导出时的剪辑 v3', snapshot.reviewedCut);
  assert.match(old, /已核对本版文案[\s\S]*封面字「迎新」/);
  assert.doesNotMatch(old, /旧版选帧|选帧版本待核对/);
});
