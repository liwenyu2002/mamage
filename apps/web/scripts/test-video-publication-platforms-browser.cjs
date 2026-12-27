const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('../../server/node_modules/playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://publication-platforms.test';
const input = path.join(root, 'src/publication-platforms-fixture.jsx');
const key = 'mamage_video_publication_v1:platforms-fixture';

async function bundle() {
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'publication-platforms-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import { createAppRoot } from './createAppRoot';
        import VideoPublication from './VideoPublication';
        import VideoRenderPublications from './VideoRenderPublications';
        import './global.css';
        import './ui/darkTheme.css';
        const updated = location.search.includes('recut');
        const long = location.search.includes('long');
        const offsets = [{ clip: { id: 'one', title: '校园开放日', sourceId: 'film', inPoint: 0, outPoint: 1,
          transcriptCue: { start: 0.1, end: 0.3 } }, start: 0, end: 1 }];
        fetch('/fixture.webm').then(r => r.blob()).then(file => {
          function App() {
            const [open, setOpen] = React.useState(true);
            return open ? <VideoPublication currentCutLabel={updated ? '当前剪辑 v2' : '当前剪辑 v1'}
              currentCut={{version: updated ? 2 : 1, fingerprint: updated ? 'b' : 'a'}}
              storageKey="${key}" offsets={offsets} sources={[{id:'film', name:'采访片', url:URL.createObjectURL(file)}]}
              spokenCaptions={[{clipId:'one', text:'校友回来了', originalText:'校友回来啦', start:0.1, end:0.3}]}
              previewCaptions={long ? Array.from({length: 480}, (_, i) => ({
                start:i / 500, end:(i + 1) / 500, text:'现场环节'.repeat(30) + i,
              })) : [{text:'实验室参观', start:updated ? 0.6 : 0.4, end:0.8}]}
              IncomingPublication={null} onClose={() => setOpen(false)} /> :
              <VideoRenderPublications jobId="2" count={1} version={1} />;
          }
          createAppRoot().render(<App />);
        });
      ` : null,
    }],
  });
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/' + output.find(file => file.fileName.endsWith('.css')).fileName + '">' +
    '<div id="root"></div><script type="module" src="/' + output.find(file => file.isEntry).fileName + '"></script>';
  return { html, assets: new Map(output.map(file => ['/' + file.fileName, file])) };
}

async function download(page, control) {
  const [file] = await Promise.all([page.waitForEvent('download'), control.click()]);
  const stream = await file.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

test('分平台编辑、选帧、时间目录、改剪复核以及随片交接', { timeout: 35000 }, async t => {
  const app = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [320, 1024]) await t.test(String(width), async t => {
    const mobile = width === 320;
    const page = await browser.newPage({ viewport: { width, height: 720 }, hasTouch: mobile, isMobile: mobile });
    t.after(() => page.close());
    page.setDefaultTimeout(4500);
    const errors = [];
    let snapshot;
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(mobile => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: value => { window.copied = value; } } });
      if (mobile) document.addEventListener('DOMContentLoaded', () => document.documentElement.dataset.glassTheme = 'dark');
    }, mobile);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: app.html });
      if (url.pathname === '/fixture.webm') return route.fulfill({ contentType: 'video/webm', path: path.join(__dirname, 'fixtures/video-1s.webm') });
      if (url.pathname === '/api/video-projects/renders/2/publications') return route.fulfill({ json: {
        items: [{ platform: 'xiaohongshu', draft: snapshot }],
      } });
      const asset = app.assets.get(url.pathname);
      return asset ? route.fulfill({ contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: asset.code || asset.source }) : route.abort();
    });
    const button = name => page.getByRole('button', { name, exact: true });
    const field = name => page.getByRole('textbox', { name, exact: true });
    const body = field('正文');
    const chapters = page.getByText('选段生成时间目录', { exact: true });
    const cover = page.locator('.ve-publication-cover > summary');
    const focused = locator => locator.evaluate(el => el === document.activeElement);
    async function checkAppend() {
      assert.equal(await chapters.evaluate(el => el.parentElement.open), false);
      assert.ok(await body.evaluate(el => {
        const area = el.closest('.mamage-modal-body').getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        return rect.top >= area.top && rect.bottom <= area.bottom &&
          el.scrollTop + el.clientHeight >= el.scrollHeight - 1 && el.selectionStart === el.value.length;
      }), '追加后正文和末尾目录应在可视区域内');
    }
    async function select(name) {
      await page.getByLabel('发布平台').selectOption(name);
      assert.equal(await page.locator('.ve-publication > .ve-publication-tool').count(), 1, name + ' 只保留当前频道工具');
    }
    async function checkWidth() {
      assert.equal(await page.locator('.ve-publication').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    }
    await page.goto(origin);
    const lead = field('导语');
    const material = page.getByLabel('报道材料');
    const tool = page.locator('.ve-publication-tool');
    await tool.getByText(/原转录「校友回来啦」 · 采用校对稿「校友回来了」/).waitFor();
    await material.selectOption({ index: 1 });
    assert.match(await material.locator('option:checked').innerText(), /^校园开放日/);
    await tool.getByText(/成片 00:00\.000–00:01\.000 · 片段标题/).waitFor();
    assert.equal(await tool.locator('small').filter({ hasText: '校园开放日' }).count(), 0, '出处下不再重复材料全文');
    await material.selectOption({ index: 0 });
    await button('整理为引语').click();
    await field('摄制署名').fill('学生记者团');
    const article = '校园开放日\n\n“校友回来了”\n\n摄制｜学生记者团';
    assert.equal(await body.inputValue(), article);
    assert.equal(await lead.inputValue(), '校园开放日');
    const news = '6月8日，学校举办校园开放日，百名校友返校。';
    await lead.fill(news);
    assert.equal(await body.inputValue(), article.replace('校园开放日', news));
    assert.ok(await focused(lead));
    await page.getByText('查看完整导语').click();
    await tool.getByText(news, { exact: true }).waitFor();
    await button('复制交接单').click();
    assert.match(await page.evaluate(() => window.copied), /原片《采访片》[\s\S]*原转录 · 校友回来啦\n校对稿 · 校友回来了/);
    await body.fill('摄制｜学生记者团');
    assert.equal(await lead.inputValue(), '');
    await lead.fill(news);
    assert.equal(await body.inputValue(), news + '\n\n摄制｜学生记者团');
    await body.fill('“校友回来了”\n\n摄制｜学生记者团');
    await lead.fill('“校园开放日”');
    assert.equal(await lead.inputValue(), '“校园开放日”', '活动名的引号不会把导语变成引语');
    await lead.fill('校园开放日');
    assert.equal(await body.inputValue(), article);
    await checkWidth();
    await select('douyin');
    await button('设为开场').press('Enter');
    assert.equal(await field('开场一句').inputValue(), '校友回来了');
    await field('开场一句').fill('你还记得这里吗？');
    const description = await body.inputValue();
    await body.fill(description + '，校友重回实验室。\n\n你最想带谁回来看看？');
    assert.ok(await body.evaluate(el => el.scrollHeight <= el.clientHeight + 1), '三段描述和段间空行可同时查看');
    await body.fill(description);
    await checkWidth();
    await select('xiaohongshu');
    assert.ok(await body.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      return top < el.closest('.mamage-modal-body').getBoundingClientRect().bottom &&
        top < document.querySelector('.ve-publication-cover').getBoundingClientRect().top;
    }), '首屏能看到笔记正文，封面在正文之后');
    await chapters.click();
    await page.getByRole('checkbox', { name: /实验室参观/ }).check();
    const append = button('按时间追加到笔记（1）');
    if (mobile) await append.tap();
    else await append.press('Enter');
    await checkAppend();
    assert.ok(await focused(mobile ? chapters : body), '触摸不唤起键盘，键盘追加直接进入正文');
    if (mobile) await page.keyboard.press('Tab');
    assert.ok(await focused(body));
    await page.keyboard.press('Tab');
    assert.ok(await focused(cover), '正文后可直接进入封面选帧');
    assert.equal(await page.locator('.ve-publication video').count(), 0);
    await page.keyboard.press('Tab');
    const shot = page.getByLabel('取景片段', { exact: true });
    assert.ok(await focused(shot));
    if (!mobile) {
      const picker = await shot.boundingBox();
      const preview = await button('查看原片画面').boundingBox();
      assert.ok(preview.y < picker.y + picker.height && preview.x >= picker.x + picker.width, '宽屏同一行选片和预览');
    }
    await button('查看原片画面').click();
    await page.waitForFunction(() => document.querySelector('.ve-publication video')?.currentTime > 0.45);
    await checkWidth();
    await page.getByRole('slider').press('ArrowRight');
    await button('采用此时间点')[mobile ? 'tap' : 'click']();
    await field('封面字').fill('回母校');
    await field('话题').fill('校友 ＃校友');
    await checkWidth();
    await button('按当前片段重新核对').click();
    await button('确认已核对当前剪辑').click();
    const sheet = await download(page, button('下载交接单'));
    assert.match(sheet, /已核对本版[\s\S]*00:00.400  实验室参观[\s\S]*成片 00:00.500[\s\S]*封面字「回母校」/);
    await button('复制交接单').click();
    assert.equal(await page.evaluate(() => window.copied), sheet);
    await button('复制正文与话题').click();
    assert.equal(await page.evaluate(() => window.copied), '校友回来了\n\n00:00.400  实验室参观\n\n#校友');
    await select('wechat');
    assert.equal(await body.inputValue(), article);
    await select('douyin');
    assert.equal(await body.inputValue(), '你还记得这里吗？\n\n校园开放日');
    snapshot = await page.evaluate(key => JSON.parse(localStorage.getItem(
      Object.keys(localStorage).find(name => name.startsWith(key + ':revision:xiaohongshu:')))).draft, key);
    await page.goto(origin + '/?recut');
    await select('xiaohongshu');
    assert.equal(await field('封面字').inputValue(), '回母校');
    await button('按当前片段重新核对').click();
    await page.getByText(/以下出处与当前片段或时间不符/).waitFor();
    assert.equal(await button('确认已核对当前剪辑').isDisabled(), true);
    await button('采用此时间点').click();
    await field('封面字').fill('改剪后的封面');
    assert.equal(await button('确认已核对当前剪辑').isDisabled(), true, '只重选封面仍有旧目录');
    assert.equal(await body.inputValue(), '校友回来了\n\n00:00.400  实验室参观');
    assert.ok(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))),
      '待核目录不应拦截已保存文案离开');
    const manual = '校友回来了\n\n00:00.400  实验室门口集合（手改）';
    await body.fill(manual);
    assert.equal(await button('更新目录时间（1）').count(), 0);
    assert.ok(await button('确认已核对当前剪辑').isEnabled(), '已手改的目录不强制重录');
    await body.fill(manual + '\n00:00.400  实验室参观');
    assert.ok(await button('确认已核对当前剪辑').isDisabled(), '旧目录重新出现时再次拦截');
    await button('更新目录时间（1）')[mobile ? 'tap' : 'click']();
    assert.equal(await body.inputValue(), manual + '\n00:00.600  实验室参观');
    assert.equal(await button('确认已核对当前剪辑').isEnabled(), true);
    await button('确认已核对当前剪辑').click();
    const recut = await download(page, button('下载交接单'));
    assert.match(recut, /已核对本版[\s\S]*00:00\.600  实验室参观/);
    assert.doesNotMatch(recut, /00:00\.400  实验室参观/);
    await button('取消').click();
    await button('随片文案').click();
    await page.getByText('随片历史记录 · 未比对导出时的字幕', { exact: true }).waitFor();
    const old = await download(page, button('下载随片交接单'));
    assert.match(old, /随片历史记录 · 未比对导出时的字幕/);
    assert.match(old, /导出时的剪辑 v1[\s\S]*回母校/);
    assert.match(old, /00:00\.400  实验室参观/);
    assert.doesNotMatch(old, /改剪后的封面/);
    await page.goto(origin + '/?long');
    await checkWidth();
    assert.equal(await material.locator('option').count(), 482);
    await material.evaluate(el => { window.firstOption = el.firstElementChild; });
    await body.pressSequentially('test');
    assert.equal(await material.evaluate(el => window.firstOption === el.firstElementChild), true);
    assert.equal(await page.locator('.ve-publication video').count(), 0);
    await select('xiaohongshu');
    assert.equal(await page.getByRole('checkbox', { includeHidden: true }).count(), 0);
    const notes = '回到母校的第一站，参观实验室。\n'.repeat(18);
    await body.fill(notes);
    await body.evaluate(el => { el.scrollTop = 0; });
    await chapters.click();
    await page.getByRole('checkbox', { name: /校园开放日/ }).check();
    await append.click();
    assert.equal(await body.inputValue(), notes + '\n\n00:00  校园开放日');
    await checkAppend();
    await chapters.click();
    assert.ok(await page.getByRole('checkbox', { name: /校园开放日/ }).isDisabled());
    await chapters.click();
    if (mobile) {
      const long = '校园开放日·'.repeat(8) + 'StudentMediaCenter'.repeat(4);
      async function editLine(name, value, label = name) {
        await field(name).fill(value);
        assert.ok(await field(name).evaluate(el => el === document.activeElement), name + '输入后保留焦点');
        await page.getByText('查看完整' + label, { exact: true }).tap();
        await page.locator('.ve-publication-tool details[open]').getByText(value, { exact: true }).waitFor();
        await checkWidth();
        await button('复制' + label).press('Enter');
        assert.equal(await page.evaluate(() => window.copied), value);
      }
      for (const platform of ['wechat', 'douyin', 'xiaohongshu']) {
        await select(platform);
        const before = await body.inputValue();
        const topics = await field('话题').inputValue();
        await editLine('标题', platform + long);
        assert.equal(await body.inputValue(), before);
        if (platform === 'douyin') {
          const opening = long + '还记得这里吗？';
          await editLine('开场一句', opening, '开场句');
          assert.equal(await body.inputValue(), opening + before.slice(before.indexOf('\n')));
        }
        assert.equal(await field('话题').inputValue(), topics);
        assert.equal(await field('标题').inputValue(), platform + long);
      }
    }
    assert.deepEqual(errors, []);
  });
});
