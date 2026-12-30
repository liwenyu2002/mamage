const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');

const hooks = registerHooks({
  resolve(name, context, next) {
    return next(['./newsExcerpt', './projectCalendar', './recordId'].includes(name) ? name + '.js' : name, context);
  },
});
const { addPublicationClip, dropPublicationClip, formatPublicationExcerpts, makePublishedWechatDraft, publicationManuscript } = require('../src/utils/publicationClips.js');
const { keepNewsEdition, newsGenerationBase, newsBatchBase, newsGenerationConflicts } = require('../src/utils/newsWriterState.js');
hooks.deregister();

const post = Object.freeze({ title: '校园开放日', body: '同学们演示了第一台样机。', platform: 'wechat_article',
  platformName: '公众号', publishedOn: '2026-03-22', url: 'https://example.test/1', id: 8, canRemove: true });
const material = post.title + '\n\n' + post.body;
const initial = Object.freeze({ sourceMaterial: '采访笔记', referenceArticle: '文风参考', channelContent: { weibo: {} } });

test('已发稿改编保留在编版本，包括仅确定了配图顺序的笔记', () => {
  const covers = { extra: { deliveryPhotoIds: [9, 3] } };
  assert.equal(keepNewsEdition(covers), false);
  assert.equal(keepNewsEdition({ ...covers, manual: true }), true);
  assert.equal(keepNewsEdition(covers, { published: true }), true);
  assert.equal(keepNewsEdition({ title: '原先的生成稿' }, { standalone: false, published: true }), true);
  assert.equal(keepNewsEdition({ manual: true, markdownText: '  ' }, { published: true }), false);
});

test('混合材料只转换仍能定位的已发稿纯文字，保留编辑手写的 Markdown', () => {
  const one = { kind: 'material', text: '**原样保留**' };
  const two = { kind: 'material', text: '# 一行' };
  const intro = '# 我的导语';
  const raw = [intro, two.text, one.text].join('\n\n');
  const clips = [one, { kind: 'style', text: intro }, two];
  const render = value => formatPublicationExcerpts(value, clips, text => '[' + text + ']');
  assert.equal(render(raw), intro + '\n\n[# 一行]\n\n[**原样保留**]');
  assert.equal(render(one.text + '已修订'), one.text + '已修订');
  assert.equal(render(two.text + '\n' + two.text), two.text + '\n' + two.text);
});

test('只取第二段时，不能把未选的第一段作为自动标题带入写稿', () => {
  const draft = makePublishedWechatDraft({ ...post, omitTitle: true });
  assert.equal(draft.formValues.sourceMaterial, post.body);
  assert.equal(draft.publicationClips[0].title, post.title, '出处保留原稿名称');
  assert.equal(publicationManuscript(post.body, draft.publicationClips), null);
});

test('跳过首段后，小红书选段中的同名行在恢复草稿后仍属于正文', () => {
  const body = '校园开放日\n下午场改在报告厅。';
  const source = { ...post, platform: 'xiaohongshu', platformName: '小红书', body };
  const draft = addPublicationClip({}, { ...source, omitTitle: true }, 'material');
  const { sourceMaterial, publicationClips } = JSON.parse(JSON.stringify(draft));
  assert.equal(sourceMaterial, body);
  assert.equal(publicationClips[0].title, post.title);
  assert.equal(publicationManuscript(sourceMaterial, publicationClips), null);
  const full = addPublicationClip({}, source, 'material');
  assert.deepEqual(publicationManuscript(full.sourceMaterial, full.publicationClips),
    { title: post.title, body: '下午场改在报告厅。' });
});

test('空标题或跳过首段的微博选段转公众号，保留重复行、空行和原顺序', () => {
  const body = '第二段\n\n***\n\n第二段\n第三段';
  for (const fields of [{ title: '' }, { title: '第一段', omitTitle: true }]) {
    const source = { platform: 'weibo', platformName: '微博', ...fields, body };
    const { formValues, publicationClips } = makePublishedWechatDraft(source);
    assert.equal(formValues.sourceMaterial, body);
    assert.equal(publicationManuscript(body, publicationClips), null);
    assert.equal(addPublicationClip({}, source, 'style').referenceArticle, body);
  }
});

test('失败后加入已发稿，重试和恢复都保留未改动的旧稿，不影响已交付渠道或空稿', () => {
  for (const [kind, origin] of [['material', { sourceJobId: 7 }], ['style', { manual: true }]]) {
    const article = { ...origin, title: '旧标题', markdownText: '上次核实的正文。' };
    const base = newsGenerationBase(article);
    const draft = { ...initial, channelContent: { weibo: article, report_brief: article },
      channelJobs: { weibo: { jobId: 8, status: 'failed' }, report_brief: { jobId: 9, status: 'succeeded' },
        press_release: { jobId: 10, status: 'failed' } }, processedJobIds: ['9'],
      generationBase: { weibo: base, report_brief: base, press_release: newsGenerationBase() } };
    assert.equal(newsBatchBase(draft, 'weibo'), draft.generationBase);
    assert.equal(newsGenerationConflicts(article, base, 8), false);
    const next = addPublicationClip(draft, post, kind);
    const retry = newsBatchBase(next, 'weibo');
    assert.equal(retry.weibo.keepOriginal, true);
    assert.equal(newsGenerationConflicts(article, retry.weibo, 8), true);
    assert.equal(retry.report_brief, base);
    assert.equal(retry.press_release, draft.generationBase.press_release);
    assert.equal(draft.generationBase.weibo, base);
    assert.deepEqual(newsBatchBase(JSON.parse(JSON.stringify(next))), retry, '回执丢失后直接恢复成功结果');
  }
});

test('写作材料包含一次标题，文风只用选段，两者都不混入链接、日期或权限', () => {
  const draft = addPublicationClip(initial, post, 'material');
  const next = addPublicationClip(draft, post, 'style');
  assert.equal(next.sourceMaterial, initial.sourceMaterial + '\n\n' + material);
  assert.equal(next.referenceArticle, initial.referenceArticle + '\n\n' + post.body);
  assert.equal(next.channelContent, initial.channelContent);
  assert.equal(next.publicationClips.length, 2);
  assert.equal(next.publicationClips[0].url, post.url);
  assert.equal(next.publicationClips[1].publishedOn, post.publishedOn);
  assert.equal(next.publicationClips[1].canRemove, undefined);
  assert.equal(next.publicationClips[1].id, undefined);
  assert.equal(addPublicationClip({}, { ...post, body: material }, 'material').sourceMaterial, material);
  const removed = dropPublicationClip(next, next.publicationClips[0]);
  assert.equal(removed.sourceMaterial, initial.sourceMaterial);
  assert.equal(removed.referenceArticle, next.referenceArticle);
  assert.equal(removed.publicationClips.length, 1);
});

test('空白、重复或超长段落不会污染已有材料', () => {
  assert.throws(() => addPublicationClip(initial, { ...post, body: ' \t ' }, 'material'), /有文字/);
  const once = addPublicationClip(initial, post, 'material');
  assert.throws(() => addPublicationClip(once, post, 'material'), /已有/);
  const limit = addPublicationClip({}, { ...post, body: '文'.repeat(20000) }, 'style');
  assert.equal(limit.referenceArticle.length, 20000);
  assert.throws(() => addPublicationClip(limit, post, 'style'), /20000/);
  assert.throws(() => addPublicationClip({}, { ...post, body: '文'.repeat(20000) }, 'material'), /20000/);
  assert.equal(once.publicationClips.length, 1);
});

test('恢复 Windows 换行的材料和文风后，重复摘用不会再次追加或改写旧文本', () => {
  const source = { ...post, body: '第一段。\n第二段。' };
  const draft = { sourceMaterial: '采访笔记\r\n' + post.title + '\r\n\r\n第一段。\r\n第二段。\r\n后文',
    referenceArticle: '第一段。\r\n第二段。' };
  for (const kind of ['material', 'style']) assert.throws(() => addPublicationClip(draft, source, kind), /已有/);
  const next = addPublicationClip(draft, { ...source, body: '另一段。' }, 'material');
  assert.equal(dropPublicationClip(next, next.publicationClips[0]).sourceMaterial, draft.sourceMaterial);
});

test('移除摘录只清理为它追加的换行，保留用户手写的布局和后文', () => {
  for (const before of ['', '前文', '前文\n', '前文\n\n', '前文\n\n\n', '前文\r\n\r\n', '前文\n   ']) {
    const draft = addPublicationClip({ sourceMaterial: before }, post, 'material');
    const result = dropPublicationClip({ ...draft, sourceMaterial: draft.sourceMaterial + '\n\n后文' }, draft.publicationClips[0]);
    assert.equal(result.sourceMaterial, before + '\n\n后文');
    assert.equal(result.kept, false);
  }
  const first = addPublicationClip({}, post, 'style');
  const second = addPublicationClip(first, { ...post, body: '另一篇' }, 'style');
  assert.equal(dropPublicationClip(second, second.publicationClips[0]).referenceArticle, '另一篇');
});

test('改写、粘连或复用了段落时，只移除出处，不猜测要删除的文字', () => {
  const draft = addPublicationClip(initial, post, 'material');
  for (const edited of [material + '有调整', material + '\n\n' + material, '改写后的文本']) {
    const result = dropPublicationClip({ ...draft, sourceMaterial: edited }, draft.publicationClips[0]);
    assert.equal(result.sourceMaterial, edited);
    assert.equal(result.kept, true);
    assert.equal(result.publicationClips.length, 0);
  }
});

test('用旧稿起草公众号时只带选段和出处，不生成正文、不复制照片或工作空间权限', () => {
  const draft = makePublishedWechatDraft(post);
  assert.deepEqual(draft.formValues, { sourceMaterial: material });
  assert.equal(draft.activeChannelKey, 'wechat_article');
  assert.deepEqual(draft.selectedChannels, ['wechat_article']);
  assert.deepEqual(draft.selectedPhotos, []);
  assert.deepEqual(draft.channelContent, {});
  assert.equal(draft.publicationClips[0].text, material);
});

test('单篇未改动的材料起稿时分离标题；手写内容、混合材料和文风不推断标题', () => {
  const { publicationClips } = addPublicationClip({}, post, 'material');
  assert.deepEqual(publicationManuscript(material, publicationClips), { title: post.title, body: post.body });
  assert.equal(publicationManuscript(material + '\n补充采访', publicationClips), null);
  assert.equal(publicationManuscript(material, []), null);
  assert.equal(publicationManuscript(material, [{ title: post.title, text: material, kind: 'style' }]), null);
});

const { appendActivityMaterial, detachActivitySource, editSourceMaterial } = require('../src/utils/newsSourceLinks.js');
const { redactWechatActivityMaterial } = require('../src/utils/wechatRecoveryMaterial.js');
const report = { eventId: 7, assetId: 18, version: 'a'.repeat(64), url: 'https://activity.test/18',
  excerpts: ['论坛报道\n\n公众号 · 会前预告', '存档原文\n撤回的安排。'] };
const imported = report.excerpts.join('\n' + report.url + '\n\n');
const activityForm = appendActivityMaterial({ sourceMaterial: '采访笔记' }, imported, [report]);
const mixed = addPublicationClip(addPublicationClip(activityForm, post, 'material'), post, 'style');
const local = { formValues: editSourceMaterial(activityForm, mixed.sourceMaterial + '\n\n追加的采访记录。'),
  publicationClips: mixed.publicationClips, referenceArticle: mixed.referenceArticle, interviewText: '单独记录的采访原话' };

test('同址已发稿和活动选段共用一份原文，保留活动版本，移除任一出处不删另一份材料', () => {
  const ref = { ...report, url: post.url, excerpts: [post.body] };
  const excerpt = post.body + '\n\n' + post.url;
  const published = addPublicationClip({}, post, 'material');
  const clips = published.publicationClips;
  const append = (form, source = ref) => appendActivityMaterial(form, excerpt, [source], clips);
  const both = append(published);
  assert.equal(both.sourceMaterial, material + '\n\n' + post.url);
  assert.deepEqual(both.activitySources, [ref]);
  assert.deepEqual(append(both), both);
  assert.equal(append(both, { ...ref, version: 'b'.repeat(64) }), null);
  assert.equal(detachActivitySource(both, ref, clips).form.sourceMaterial.trim(), material);
  const edited = { ...both, sourceMaterial: both.sourceMaterial.replace(post.title, '改过的标题') };
  assert.equal(detachActivitySource(edited, ref, clips).form.sourceMaterial.trim(), '改过的标题\n\n' + post.body);
  assert.ok(dropPublicationClip(both, clips[0]).sourceMaterial.includes(excerpt));
  const activity = appendActivityMaterial({}, excerpt, [ref]);
  assert.throws(() => addPublicationClip(activity, post, 'material'), /已有/);
  assert.ok(addPublicationClip(activity, { ...post, body: '另一段。' }, 'material').sourceMaterial.includes('另一段。'));
  assert.ok(append({ sourceMaterial: '手动改过。' }).sourceMaterial.includes(excerpt));
});

test('撤回整段活动报道，只保留两侧手写记录、独立已发稿和文风，二次打开不丢材料', () => {
  const clean = redactWechatActivityMaterial(local);
  assert.deepEqual(clean, { ...local, formValues: { activitySources: [],
    sourceMaterial: '采访笔记\n\n' + material + '\n\n追加的采访记录。' } });
  assert.ok(local.formValues.sourceMaterial.includes(imported));
  const saved = { ...clean, channelJobs: { wechat_article: { errorCode: 'ACTIVITY_SOURCE_UNAVAILABLE', sourceKind: 'activity' } } };
  assert.deepEqual(redactWechatActivityMaterial(saved), saved);
  const cleared = { ...saved, formValues: { ...saved.formValues, sourceMaterial: '' } };
  assert.equal(redactWechatActivityMaterial(cleared).formValues.sourceMaterial, '');
  const gallery = { ...saved, channelJobs: { wechat_article: { errorCode: 'ACTIVITY_SOURCE_UNAVAILABLE', sourceKind: 'gallery' } } };
  assert.equal(redactWechatActivityMaterial(gallery).formValues.sourceMaterial, material);
});

test('摘录和整篇报道同时撤回，按材料里的顺序删除，不留下链接或存档正文', () => {
  const excerpt = { ...report, assetId: 19, url: 'https://activity.test/19', excerpts: ['节选一。\n\n节选二。'] };
  const form = appendActivityMaterial(local.formValues, excerpt.excerpts[0] + '\n\n' + excerpt.url, [excerpt]);
  const draft = { ...local, formValues: { ...form, activitySources: [excerpt, report], sourceMaterial: form.sourceMaterial.replaceAll('\n', '\r\n') } };
  assert.deepEqual(redactWechatActivityMaterial(draft), redactWechatActivityMaterial(local));
});

test('活动边界无法确认，只按现有顺序保留独立且完整的材料选段，不把文风或存档混进材料', () => {
  const second = addPublicationClip({}, { ...post, title: '毕业典礼', body: '毕业生的发言。' }, 'material');
  const draft = { ...local, publicationClips: [...local.publicationClips, ...second.publicationClips] };
  for (const [sources, raw] of [
    [undefined, imported], [[], imported], [[{ url: report.url }], imported], [[null], imported],
    [[report], imported.replace('撤回', '修改')], [[report], imported.replace(report.url, '改过的链接')],
    [[report], imported + '\n\n' + imported], [[report], imported + '\n\n又抄了一次：撤回的安排。'],
    [[report], '论坛名称\n以下报道供核实活动事实。预告仅代表原计划，关联不代表照片已刊用。\n\n' + imported],
  ]) {
    const sourceMaterial = [second.sourceMaterial, raw, '不能确认归属的文字', material].join('\n\n');
    const clean = redactWechatActivityMaterial({ ...draft, formValues: { sourceMaterial, activitySources: sources } });
    assert.deepEqual(clean.formValues, { sourceMaterial: second.sourceMaterial + '\n\n' + material, activitySources: [] });
    assert.deepEqual(clean.publicationClips, draft.publicationClips);
    assert.equal(clean.referenceArticle, post.body);
  }
});

test('手动清空、删掉、改写、粘连或重复的材料不会从出处回填', () => {
  for (const sourceMaterial of ['', '  ', undefined, '只留手写内容', material + '已改', '前缀' + material, material + '\n\n' + material]) {
    const clean = redactWechatActivityMaterial({ ...local, formValues: { sourceMaterial } });
    assert.equal(clean.formValues.sourceMaterial, '');
    assert.deepEqual(clean.publicationClips, [mixed.publicationClips[1]]);
    assert.equal(clean.referenceArticle, post.body);
  }
});

test('与活动同链接或共用存档原文的摘录不能作为独立材料绕过撤回', () => {
  for (const source of [{ ...post, url: report.url }, { ...post, body: '撤回的安排。' }, { ...post, body: '链接 ' + report.url }]) {
    const added = addPublicationClip(activityForm, source, 'material');
    const clean = redactWechatActivityMaterial({ formValues: { ...activityForm, sourceMaterial: added.sourceMaterial },
      publicationClips: added.publicationClips });
    assert.doesNotMatch(clean.formValues.sourceMaterial, /校园开放日|撤回|activity\.test/);
    assert.deepEqual(clean.publicationClips, []);
  }
});
