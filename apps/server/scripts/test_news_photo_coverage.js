const assert = require('node:assert/strict');
const { test } = require('node:test');

let response = { title: '活动', markdown: '# 活动\n\n现场交流。\n\n![现场](PHOTO:1)', photos: [{ id: 1, alt: '现场' }] };
const openai = require.resolve('openai');
require.cache[openai] = { id: openai, filename: openai, loaded: true, exports: {
  OpenAI: class { constructor() { this.chat = { completions: { create: async () => ({
    choices: [{ finish_reason: 'stop', message: { content: typeof response === 'string' ? response : JSON.stringify(response) } }], usage: { total_tokens: 100 },
  }) } }; } },
} };
process.env.AI_TEXT_API_KEY = 'local-test-not-a-key';
const { generateFromPrompt } = require('../ai_function/ai_for_news/ai_for_news');
const { completeSelectedPhotos } = require('../lib/news_photo_coverage');

test('generated WeChat draft keeps only pictures inserted by the model', async () => {
  const result = await generateFromPrompt({ prompt: '校园交流活动', options: {
    channelKey: 'wechat_article', channelTemplate: { channel_key: 'wechat_article', prompt_fragments: {} },
    selectedPhotos: [1, 2, 3].map(id => ({ id, description: '现场照片' })),
  } });
  assert.deepEqual([...result.markdown.matchAll(/PHOTO:(\d+)/g)].map(match => Number(match[1])), [1]);
  assert.deepEqual(result.placeholders.map(photo => Number(photo.id)), [1]);
  assert.deepEqual(result.extra.photoCoverage, { selected: 3, included: 1, completed: 0 });
});

test('30 selected photos survive partial output, duplicate and invented IDs and appear before credits', () => {
  const selected = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, photographerId: 9 }));
  const result = completeSelectedPhotos('# 活动\n\n![已知图题](PHOTO:1)![重复](PHOTO:1)![另一张](PHOTO:2)\n\n![不存在](PHOTO:999)\n\n![外部](https://example.invalid/img.jpg)\n\n初审：待填写\n终审：待填写', selected);
  const ids = [...result.markdown.matchAll(/PHOTO:(\d+)/g)].map(match => Number(match[1]));
  assert.deepEqual(ids, selected.map(p => p.id));
  assert.equal(result.coverage.completed, 28);
  assert.equal(result.placeholders.length, 30);
  assert(result.placeholders.every(p => p.photographerId === 9 && p.url === null));
  assert.match(result.markdown, /!\[已知图题\]\(PHOTO:1\)/);
  assert.match(result.markdown, /!\[\]\(PHOTO:30\)[\s\S]*初审：待填写/);
  assert.doesNotMatch(result.markdown, /PHOTO:999|example.invalid|重复/);
  assert.deepEqual(completeSelectedPhotos(result.markdown, selected).markdown, result.markdown);
});
test('zero photos stays text-only, no photos are invented from model metadata', async () => {
  response = { title: '活动', markdown: '# 活动\n\n交流。\n\n![图](PHOTO:9)', photos: [{ id: 9, url: 'https://example.invalid' }] };
  const result = await generateFromPrompt({ prompt: '活动', options: { selectedPhotos: [] } });
  assert.doesNotMatch(result.markdown, /PHOTO:|example.invalid/);
  assert.deepEqual(result.placeholders, []);
});

test('literal photos survive generation while actual references, filenames and selected coverage stay accurate', async () => {
  const literal = ['~~~~txt', '![讲解](PHOTO:8)', '', '', '初审：示例  ', '~~~~'].join('\r\n');
  const example = '行内 `![讲解](PHOTO:8)` 和 \\![转义](PHOTO:8)';
  const body = literal + '\r\n\r\n' + example + '\r\n\r\n![实拍][album]\r\n\r\n[album]: PHOTO:9\r\n\r\n供图：学院';
  for (const output of [{ title: '活动', markdown: body, photos: [] }, body]) {
    response = output;
    const result = await generateFromPrompt({ prompt: '编辑培训', options: { selectedPhotos: [{ id: 8 }, { id: 9 }] } });
    assert.ok(result.markdown.includes(literal));
    assert.ok(result.markdown.includes(example));
    assert.deepEqual(result.placeholders.map(p => [p.id, p.alt]), [['9','实拍'], ['8','']]);
    assert.deepEqual(result.extra.photoCoverage, { selected: 2, included: 2, completed: 1 });
    assert.ok(result.markdown.indexOf('![](PHOTO:8)') < result.markdown.indexOf('供图：学院'));
    assert.equal(completeSelectedPhotos(result.markdown, [{ id: 8 }, { id: 9 }]).markdown, result.markdown);
  }
});

test('appended photos render after unfinished code and duplicate placeholders cannot remove surrounding prose', async () => {
  response = '导语。![原图](PHOTO:1)\n\n保留这段。![重复](PHOTO:1)其余正文。\n\n~~~~md\nImageCaptions:\n![示例](PHOTO:2)  ';
  const result = await generateFromPrompt({ prompt: '排版交流', options: { selectedPhotos: [{ id: 1 }, { id: 2 }] } });
  assert.ok(result.markdown.includes('保留这段。其余正文。'));
  assert.ok(result.markdown.includes('~~~~md\nImageCaptions:\n![示例](PHOTO:2)  \n~~~~\n\n![](PHOTO:2)'));
  assert.equal(result.extra.photoCoverage.completed, 1);
});

test('legacy multi-line duplicates cannot shift a caption deletion onto the next paragraph', async () => {
  response = ['# 活动', '', '![首图](PHOTO:1)', '', '![重复', '图](PHOTO:1)',
    '图题：重复说明', '', '![人物侧影](PHOTO:2)', '图题：学生代表分享阅读经历。', '正文必须保留。',
    '', '![不附图题](PHOTO:3) 同行还有正文。', '图题：这是下一段的讨论。'].join('\r\n');
  for (const options of [{}, {selectedPhotos:[{id:1},{id:2},{id:3}]}]) {
    const result = await generateFromPrompt({prompt:'交流会', options});
    assert.ok(result.markdown.includes('正文必须保留。'));
    assert.ok(result.markdown.includes('图题：这是下一段的讨论。'));
    assert.doesNotMatch(result.markdown, /重复说明|图题：学生代表/);
    assert.match(result.markdown, /学生代表分享阅读经历。\]\(PHOTO:2\)/);
    assert.deepEqual(result.placeholders.filter(p => p.caption).map(p => [p.id,p.alt,p.caption]),
      [['2','人物侧影','学生代表分享阅读经历。']]);
  }
});

test('separate model captions survive only for selected pictures', async () => {
  response = {markdown:'![握手]（占位说明）\n\n![握手](PHOTO:1)', photos:[
    {id:9,caption:'无关配图'}, {id:1,alt:'两人握手',caption:'签约仪式现场。'}, null,
  ]};
  const result = await generateFromPrompt({prompt:'报道',options:{selectedPhotos:[{id:1}]}});
  assert.deepEqual(result.placeholders.map(p => [p.id,p.alt,p.caption]), [['1','两人握手','签约仪式现场。']]);
});
