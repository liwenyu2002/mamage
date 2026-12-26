import React from 'react';
import { createAppRoot } from '../../src/createAppRoot';
import CanvasEditor from '../../src/wechat/CanvasEditor';
import { BUILTIN_BLOCKS_BY_ID } from '../../src/wechat/themes';
import WechatLayoutPanel from '../../src/WechatLayoutPanel';
import { freezeContent, writeLayoutToContent, materializeLayout, templateLayout } from '../../src/utils/wechatWorkflow';
import { THEME_PRESETS } from '../../src/wechat/themes';
import '../../src/global.css';

const image = index => '/fixture-image/' + index + '.png';
const imageCard = index => ({ uid: 'block-' + index, kind: 'styled', type: 'imageCard', src: image(index),
  caption: 'Photo ' + index, imgStyle: { aspect: '4:3', widthPct: 90 } });
const galleryTemplate = {
  id: 'observed-test', type: 'imageGroup', source: 'observed', name: '原版组图', slots: 2,
  htmlTemplate: '<svg viewBox="0 0 400 100"><image data-gallery-slot="0" href="{{photo_0}}" width="200" height="100"/><image data-gallery-slot="1" href="{{photo_1}}" x="200" width="200" height="100"/></svg>',
};
const trialDoc = Array.from({ length: 300 }, (_, index) => index === 1
  ? { uid: 'block-1', kind: 'styled', type: 'h2', content: '测试标题' } : index % 7 === 6
  ? imageCard(index)
  : { uid: 'block-' + index, kind: 'para', type: 'body', html: '校园活动纪实。'.repeat(8) + index });
const canvasDoc = trialDoc.map((block, index) => index === 12 || index === 13 ? {
  ...imageCard(index), galleryId: 'observed', galleryStyle: galleryTemplate.id, galleryTemplate,
} : index === 18 ? { uid: block.uid, kind: 'raw',
  html: '<div><p>导入图片</p><img src="' + image(index) + '" width="120" height="90" alt="导入图"></div>' }
  : index === 286 ? { ...block, blockId: 'builtin-imageCard-film-frame' }
  : block);
const confirmed = { article: { markdown: '隔离测试稿' }, source: { title: '长稿测试', doc: trialDoc } };
const headers = {};
const currentLayout = {
  title: '当前排版', doc: trialDoc.map(block => block.uid === 'block-1' ? { ...block, blockId: 'db-heading' } : block),
  blockConfig: { accent: '#345678' },
  sourceDocument: { styleBlocks: {
    'db-heading': { id: 'db-heading', type: 'h2', htmlTemplate: '<p style="color:{{accent}}">{{content}}</p>' },
  } },
};
window.blockRenders = 0;
window.picked = [];
window.latencies = [];
document.addEventListener('input', event => {
  if (!event.target.matches('.cve-para')) return;
  const start = performance.now();
  requestAnimationFrame(() => requestAnimationFrame(() => window.latencies.push(performance.now() - start)));
}, true);

function LongTrial({ count }) {
  const [result, setResult] = React.useState(null);
  const { snapshot, existing } = React.useMemo(() => {
    const article = { title: '合成长稿', markdown: Array.from({ length: count }, (_, index) => `合成段落 ${index + 1}`).join('\n\n') };
    const snapshot = freezeContent(article);
    const layout = materializeLayout(snapshot, templateLayout(snapshot.source, THEME_PRESETS.minimal));
    return { snapshot, existing: { ...layout, doc: layout.doc.map((block, index) => index === count - 1
      ? { ...block, html: '画布末段编辑', manualStyle: true } : block) } };
  }, [count]);
  return <>
    <WechatLayoutPanel headers={headers} confirmed={snapshot} current existing={existing} onApply={(_, layout) => {
      const written = writeLayoutToContent(snapshot.article, { ...layout,
        doc: [...layout.doc, { uid: 'extra', kind: 'para', html: '画布新增段落' }] });
      setResult({ trialBlocks: layout.doc.length, writtenBlocks: written.snapshot.source.doc.length,
        manualStyle: layout.doc.at(-1).manualStyle, ending: written.snapshot.source.doc.slice(-2).map(block => block.html) });
      return true;
    }} />
    <output>{JSON.stringify(result)}</output>
  </>;
}

function Fixture() {
  const [doc, setDoc] = React.useState(canvasDoc);
  const [selected, setSelected] = React.useState(null);
  const [appliedColor, setAppliedColor] = React.useState('');
  const [existing, setExisting] = React.useState(currentLayout);
  const [accent, setAccent] = React.useState('#123456');
  const [callbackVersion, setCallbackVersion] = React.useState('original');
  React.useLayoutEffect(() => {
    window.fixture = {
      read: () => doc, setAccent, setCallbackVersion,
      patch: (uid, patch) => setDoc(previous => previous.map(block => block.uid === uid ? { ...block, ...patch } : block)),
      remove: uid => setDoc(previous => previous.filter(block => block.uid !== uid)),
      refreshCurrent: (src, accent) => setExisting(previous => ({ ...previous,
        doc: previous.doc.map(block => block.uid === 'block-6' ? { ...block, src } : block),
        blockConfig: { ...previous.blockConfig, accent },
      })),
    };
  }, [doc]);
  if (location.search === '?trial') return <>
    <WechatLayoutPanel headers={headers} confirmed={confirmed} current existing={existing}
      onApply={(_, candidate) => { setAppliedColor(candidate.blockConfig.accent); return true; }} />
    <output>{appliedColor}</output>
  </>;
  return <main style={{ width: 560, margin: '24px auto' }}>
    <CanvasEditor doc={doc} blocksById={BUILTIN_BLOCKS_BY_ID} onChange={setDoc} selectedUid={selected} onSelect={setSelected}
      globalAccent={accent}
      onRequestImagePick={(uid, index) => {
        window.picked.push([uid, index]);
        window.lastAction = { action: 'pick', uid, index, callbackVersion };
      }}
      onRequestImageEdit={(uid, index) => {
        window.lastAction = { action: 'edit', uid, index, callbackVersion };
      }} />
  </main>;
}

const count = Number(new URLSearchParams(location.search).get('longTrial'));
createAppRoot().render(count ? <LongTrial count={count} /> : <Fixture />);
