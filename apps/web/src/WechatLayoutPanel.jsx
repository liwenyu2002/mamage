import React from 'react';
import { createClientRequestId } from './utils/clientRequestId';
import { withLayoutReceiptLock } from './utils/newsSubmission';
import { assertCurrentSession, getToken, sessionHeaders } from './services/sessionToken';
import DOMPurify from './utils/articlePurifier';
import PreviewBody from './ui/PreviewBody';
import { Button, Modal, TextArea, SegmentedControl } from './ui';
import { IconSparkleAI, IconChevronLeft } from './ui/icons';
import { request } from './services/request';
import { pollEditorJob } from './services/editorJobPolling';
import { THEME_PRESETS, WECHAT_THEMES, BUILTIN_BLOCKS_BY_ID, applyBlock, paragraphTypography } from './wechat/themes';
import { normalizeLayoutLibrary, templateLayout, captureStyleSource, buildStyleTrial, mergeContentIntoLayout, layoutArtwork, materializeLayout } from './utils/wechatWorkflow';
import { docToPreview, docToPlainText } from './wechat/docModel';
import { escapeHtml } from './utils/escapeHtml';
import { imageRuns } from './wechat/imageGroups';
import { wechatSampleReference } from './wechat/sampleReferences';

function templateExcerpt(source) {
  const block = source.doc.find(item => (item.type === 'h2' || item.type === 'h3') && item.content?.trim());
  const text = (block ? docToPlainText([block]) : source.title || '').replace(/\s+/gu, ' ').trim();
  const paragraph = source.doc.find(item => item.kind === 'para' && item.html?.trim());
  return { title: text && text.length <= 32 ? text : '小标题示例',
    body: paragraph ? docToPlainText([paragraph]).slice(0, 80) : '' };
}

const TemplateSample = React.memo(function TemplateSample({ heading, excerpt, style }) {
  // Treat draft text as literal text, even when it contains markup or theme slots.
  const content = escapeHtml(excerpt.title).replace(/\{/g, '&#123;');
  const sample = heading && DOMPurify.sanitize(applyBlock(heading, { content, accent: style?.accent || THEME_PRESETS.minimal.accent }),
    { FORBID_TAGS: ['button', 'input', 'a', 'img', 'video', 'audio'], RETURN_DOM_FRAGMENT: true });
  return <div aria-hidden="true" className="wechat-template-sample">
    <PreviewBody value={sample} />
    {excerpt.body && <p style={{ ...paragraphTypography(style?.body || style), marginBottom: 0 }}>{excerpt.body}</p>}
  </div>;
});

const readReceipt = key => key ? JSON.parse(localStorage.getItem(key) || 'null') : null;
function cachedReceipt(key) {
  try { return readReceipt(key); } catch { return null; }
}

export default function WechatLayoutPanel({ headers, confirmed, current, existing, active = true, storageKey, onBack, onApply, onSaveContent }) {
  const jobKey = storageKey ? `${storageKey}:layout-job` : null;
  const finishedKey = jobKey ? `${jobKey}:finished` : null;
  const [choice, setChoice] = React.useState(() => cachedReceipt(jobKey) ? 'ai' : 'template');
  const [template, setTemplate] = React.useState('');
  const [slowLibrary, setSlowLibrary] = React.useState(false);
  const [observed, setObserved] = React.useState({ templates: [], brandImageSets: [], library: {}, loading: true, error: '' });
  const [failedAssets, setFailedAssets] = React.useState([]);
  const [brief, setBrief] = React.useState(() => cachedReceipt(jobKey)?.brief || '');
  const [pending, setPending] = React.useState(() => cachedReceipt(jobKey));
  const [brandChoice, setBrandSetId] = React.useState(() => pending?.brandSetId ?? null);
  const savedAssets = existing?.sourceDocument?.brandAssets || [];
  const savedSetId = existing?.sourceDocument?.brandSetId || observed.brandImageSets.find(set =>
    set.assets?.some(asset => savedAssets.some(saved => saved.id === asset.id)))?.id || '';
  const brandSetId = brandChoice ?? savedSetId;
  const [assetSelections, setAssetSelections] = React.useState(() => pending?.assetSelections || {});
  const [error, setError] = React.useState('');
  const [finished, setFinished] = React.useState(() => cachedReceipt(finishedKey));
  const [uncertain, setUncertain] = React.useState(false);
  const sessionToken = React.useRef(getToken());
  const alive = React.useRef(true);
  React.useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const [submitting, setSubmitting] = React.useState(false);
  const busyRef = React.useRef(false);
  const [epoch, setEpoch] = React.useState(0);
  const [trial, setTrial] = React.useState(null);
  const [compare, setCompare] = React.useState('trial');
  const [accent, setAccent] = React.useState('');
  const [previewAccent, setPreviewAccent] = React.useState('');
  React.useEffect(() => {
    if (!active || !trial || accent === previewAccent) return;
    const timer = setTimeout(() => setPreviewAccent(accent), 100);
    return () => clearTimeout(timer);
  }, [active, trial, accent, previewAccent]);
  const base = React.useMemo(() => {
    if (!active || !existing?.sourceDocument?.markdown) return null;
    try { return mergeContentIntoLayout(confirmed, existing); }
    catch (failure) {
      if (failure.code !== 'PHOTO_EDIT_CONFLICT') return { failure };
      return { ...mergeContentIntoLayout(confirmed, existing, true), photoConflict: true };
    }
  }, [active, confirmed, existing]);
  const source = React.useMemo(() => base?.doc ? captureStyleSource(base.doc, base.title) : confirmed.source, [base, confirmed]);
  const example = React.useMemo(() => templateExcerpt(source), [source]);
  React.useEffect(() => { setTrial(null); }, [active, confirmed]);
  React.useEffect(() => {
    if (!observed.loading) return undefined;
    const timer = setTimeout(() => setSlowLibrary(true), 350);
    return () => clearTimeout(timer);
  }, [observed.loading]);
  const startTrial = (plan, library, assets, kind, setId = brandSetId, layoutSample = null, receipt = null) => {
    try {
      if (base?.failure) throw base.failure;
      const layout = base ? buildStyleTrial(base, { source, plan, library })
        : materializeLayout(confirmed, plan, library);
      if (kind === 'template') layout.sourceDocument = { ...layout.sourceDocument, layoutSample, styleSelectionId: selectedId };
      setTrial({ layout: layoutArtwork(layout, assets || [], setId), kind, receipt });
      setAccent(plan.accent); setPreviewAccent(plan.accent); setCompare('trial'); setError('');
    } catch (failure) { setError(failure.message || '无法试排，原稿未改变'); }
  };
  const candidate = React.useMemo(() => trial && ({ ...trial.layout,
    blockConfig: { ...trial.layout.blockConfig, accent } }), [trial, accent]);
  const showingCurrent = compare === 'current' && existing;
  const preview = showingCurrent ? existing : trial?.layout;
  const displayedAccent = showingCurrent ? existing.blockConfig?.accent : previewAccent;
  const trialPreview = React.useMemo(() => active && trial && preview && docToPreview(preview.doc, {
    blocksById: preview.sourceDocument?.styleBlocks, globalAccent: displayedAccent,
    body: preview.blockConfig?.body, page: preview.blockConfig?.page,
  }), [active, trial, preview, displayedAccent]);
  React.useEffect(() => {
    const controller = new AbortController();
    request('/api/wechat-style/monitor-templates', { signal: controller.signal, headers, timeoutMs: 6500 }).then(data => {
      if (controller.signal.aborted) return;
      const rows = Array.isArray(data.blocks) ? data.blocks : [];
      const library = normalizeLayoutLibrary(rows);
      for (const row of rows) {
        const id = String(row.id).startsWith('db-') ? String(row.id) : `db-${row.id}`;
        const sample = wechatSampleReference({ sourceUrl: row.sourceUrl, title: row.sourceTitle, author: row.sourceAccount });
        if (sample) Object.assign(library[id], { sourceUrl: sample.sourceUrl, sourceTitle: sample.title, sourceAccount: sample.author });
      }
      const templates = (Array.isArray(data.templates) ? data.templates : []).filter(item =>
        item?.id && item.styleIds?.h2 && (library[item.styleIds.h2] || BUILTIN_BLOCKS_BY_ID[item.styleIds.h2])?.type === 'h2');
      const brandImageSets = Array.isArray(data.brandImageSets) ? data.brandImageSets : [];
      setObserved({ templates, brandImageSets, library, loading: false, error: '' });
    }).catch(() => { if (!controller.signal.aborted) setObserved(previous => ({ ...previous, loading: false, error: '推文观察库样式暂时无法读取' })); });
    return () => controller.abort();
  }, [headers]);
  const refreshReceipts = React.useCallback(() => {
    if (!alive.current || getToken() !== sessionToken.current) return;
    const next = cachedReceipt(jobKey);
    if (next) setChoice('ai');
    setPending(last => last?.clientRequestId === next?.clientRequestId ? last : next);
    setFinished(cachedReceipt(finishedKey));
  }, [jobKey, finishedKey]);
  React.useEffect(() => {
    const changed = event => {
      if (event.storageArea === localStorage && (event.key === jobKey || event.key === finishedKey || event.key === null)) {
        refreshReceipts();
      }
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [jobKey, finishedKey, refreshReceipts]);

  const changeReceipts = async change => {
    const applied = await withLayoutReceiptLock(jobKey, () => {
      if (!alive.current) return false;
      assertCurrentSession(sessionToken.current);
      return change(readReceipt(jobKey), readReceipt(finishedKey));
    });
    refreshReceipts();
    return applied;
  };
  const clearFinished = async expected => {
    if (!expected) return;
    try {
      await changeReceipts((_job, result) => {
        if (JSON.stringify(result) === JSON.stringify(expected)) localStorage.removeItem(finishedKey);
      });
    } catch (failure) { setError(failure.message); }
  };
  const applyFinished = () => {
    if (!finished) return;
    if (!confirmed || finished.confirmedSignature !== confirmed.signature) {
      setError('内容稿已变化或排版与当前内容不匹配，请重新排版');
      void clearFinished(finished);
      return;
    }
    try {
      const original = finished.source;
      const shape = doc => JSON.stringify(doc.map(({ uid, ...block }) => block));
      if (original && shape(original.doc) !== shape(source.doc)) { setError('画布已修改，请重新试排'); return; }
      const ids = new Map(original?.doc.map((block, i) => [block.uid, source.doc[i].uid]));
      startTrial({ ...finished.plan, blocks: finished.plan.blocks.map(row => ({ ...row, uid: ids.get(row.uid) || row.uid })) },
        finished.library, finished.assets, 'ai', finished.brandSetId ?? brandSetId, null, finished);
    } catch (failure) { setError(failure.message || '应用失败，原稿已保留'); }
  };
  const finishPending = (id, result) => changeReceipts(job => {
    if (job?.clientRequestId !== id) return false;
    if (result) localStorage.setItem(finishedKey, JSON.stringify(result));
    localStorage.removeItem(jobKey);
    return true;
  });
  const discardPending = async () => {
    if (!pending || !window.confirm('停止跟踪这次 AI 排版？已提交的任务可能仍在处理或已计用量，重新排版会另计用量。')) return;
    try {
      if (await finishPending(pending.clientRequestId)) setError('已停止跟踪本次 AI 排版，原稿保持不变');
    } catch (failure) { setError(failure.message); }
  };
  React.useEffect(() => {
    setUncertain(false);
    if (!pending?.clientRequestId || submitting) return undefined;
    // Even an old local receipt can point to an accepted or completed task.
    // Poll its original ID until the server settles it or the editor opts out.
    return pollEditorJob(`/api/wechat-compositions/layout/${pending.clientRequestId}`, {
      headers: sessionHeaders(sessionToken.current, headers),
      async onResult(result, signal) {
        if (!result?.plan) return false;
        const library = await request('/api/wechat-style/blocks', { signal, headers: sessionHeaders(sessionToken.current, headers) });
        if (signal.aborted) return true;
        const plan = { ...result.plan, imageLayout: pending.imageLayout || 'auto' };
        const normalized = normalizeLayoutLibrary(library.blocks || []);
        const receipt = { clientRequestId: pending.clientRequestId, plan, library: normalized, assets: pending.assets,
          brandSetId: pending.brandSetId, source: pending.confirmed.source, confirmedSignature: pending.confirmed.signature, at: Date.now() };
        try { await finishPending(pending.clientRequestId, receipt); }
        catch { if (!signal.aborted) setError('排版已完成，但本机未能保存。原任务回执已保留。'); }
        return true;
      },
      onFailed(error, job) {
        setError(error || 'AI 排版未完成，原稿已保留');
        if (job.errorCode === 'MODEL_OUTCOME_UNKNOWN') {
          setUncertain(true);
          return;
        }
        void finishPending(pending.clientRequestId).catch(failure => setError(failure.message));
      },
      onForbidden: () => setError('账号或空间已变化，无法读取此排版任务'),
      onMissingReceipt: () => setError('尚未确认任务是否提交。可重试同一任务，不会重复创建。'),
      onError: () => setError('暂时无法读取排版状态，后台任务仍保留'),
    });
    // The pending request is immutable. Polling depends on its identity and request scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, epoch, jobKey, submitting, headers]);
  const submit = async (snapshot, retry = false) => {
    if (busyRef.current) return;
    busyRef.current = true; setSubmitting(true); setError('');
    try {
      const owned = await changeReceipts(job => {
        if (retry) return job?.clientRequestId === snapshot.clientRequestId;
        if (job) return false;
        localStorage.setItem(jobKey, JSON.stringify(snapshot));
        return true;
      });
      if (!owned) { setError('其他页面已更新排版任务，请先处理当前回执'); return; }
      if (!alive.current) return;
      assertCurrentSession(sessionToken.current);
      if (readReceipt(jobKey)?.clientRequestId !== snapshot.clientRequestId) { refreshReceipts(); return; }
      await request('/api/wechat-compositions/layout', { headers: sessionHeaders(sessionToken.current, headers), method: 'POST', data: {
        source: snapshot.confirmed.source, brief: snapshot.brief, clientRequestId: snapshot.clientRequestId,
      } });
      if (getToken() === sessionToken.current) setEpoch(value => value + 1);
    } catch (failure) {
      if (getToken() === sessionToken.current) {
        setError(failure.message || '排版请求暂未确认，原稿已保留');
        if (!retry && [400, 413, 422].includes(failure.status)) {
          await finishPending(snapshot.clientRequestId).catch(() => {});
        }
      }
    } finally { busyRef.current = false; setSubmitting(false); }
  };
  const aiBlockLimitExceeded = source.doc.length > 120;
  const run = () => {
    if (!current || !brief.trim() || pending || aiBlockLimitExceeded) return;
    void submit({ confirmed: { ...confirmed, source }, brief: brief.trim(), brandSetId, assetSelections, assets: selectedAssets,
      startedAt: Date.now(), clientRequestId: createClientRequestId() });
  };
  // Keep editing possible before the first monitored article is ingested,
  // or if its styles cannot be loaded. Never swap an explicit choice on arrival.
  const builtIn = WECHAT_THEMES.find(item => template === 'preset-' + item.key);
  const selectedTemplate = builtIn ? null : observed.templates.find(item => item.id === template) || observed.templates[0];
  const headingSource = selectedTemplate && observed.library[selectedTemplate.styleIds.h2];
  const layoutSample = selectedTemplate && wechatSampleReference({
    sourceUrl: selectedTemplate.sourceUrl || headingSource?.sourceUrl,
    title: selectedTemplate.sourceUrl ? selectedTemplate.sourceTitle || selectedTemplate.name : headingSource?.sourceTitle || headingSource?.name,
    author: selectedTemplate.sourceAccount || headingSource?.sourceAccount,
  });
  const showPresets = builtIn || (!observed.templates.length && (slowLibrary || !observed.loading));
  const preset = builtIn?.key || 'minimal';
  const selectedId = selectedTemplate?.id ?? 'preset-' + preset;
  const card = (id, name, headingId, style, detail) => (
    <button type="button" key={id} aria-pressed={selectedId === id} onClick={() => setTemplate(id)}>
      <span className="wechat-template-name">{name}{selectedId === id && <strong aria-hidden="true">✓ 已选</strong>}</span>
      <TemplateSample heading={observed.library[headingId] || BUILTIN_BLOCKS_BY_ID[headingId]} excerpt={example} style={style} />
      <small>{existing?.sourceDocument?.styleSelectionId === id && <strong>已用 · </strong>}{detail}</small>
    </button>
  );
  const brandAssets = observed.brandImageSets.find(set => set.id === brandSetId)?.assets || [];
  const assetChecked = asset => assetSelections[asset.id] ?? (brandChoice !== null || !savedAssets.length || savedAssets.some(item => item.id === asset.id));
  const selectedAssets = brandChoice === null && savedAssets.length
    ? [...savedAssets.filter(assetChecked), ...brandAssets.filter(asset => !savedAssets.some(saved => saved.id === asset.id) && assetChecked(asset))]
    : brandAssets.filter(assetChecked);
  const templateConfig = selectedTemplate ? { ...THEME_PRESETS.minimal, ...selectedTemplate.styleIds,
    imageGroup: selectedTemplate.imageGroup,
    accent: selectedTemplate.base?.accent || THEME_PRESETS.minimal.accent,
    body: { ...THEME_PRESETS.minimal.body, ...(selectedTemplate.base?.fontSize ? { fontSize: selectedTemplate.base.fontSize } : {}),
      ...(selectedTemplate.base?.lineHeight ? { lineHeight: selectedTemplate.base.lineHeight } : {}),
      ...(selectedTemplate.base?.textIndent === true ? { textIndent: true } : {}) },
    h1: selectedTemplate.styleIds.h1 || selectedTemplate.styleIds.h2,
    bodyStyleId: selectedTemplate.styleIds.body || 'builtin-body-plain' } : showPresets && THEME_PRESETS[preset];
  const groups = imageRuns(confirmed?.source.doc).filter(run => run.items.length > 1);
  return <section className="wechat-layout-selection" aria-label="选择公众号样式">
    <div className="wechat-layout-heading"><div><h2>{source.title || '未命名稿件'}</h2><span>{source.doc.length} 个内容块</span></div>
      <Button size="small" theme="borderless" onClick={onSaveContent}>备份内容稿</Button></div>
    {!current ? <div className="news-input-error" role="alert">内容稿已修改，请重新确认后再排版。<Button size="small" onClick={onBack}>返回确认</Button></div> : null}
    {observed.brandImageSets.length ? <fieldset className="wechat-brand-assets" disabled={Boolean(pending) || submitting}>
      <legend>首末图</legend>
      <SegmentedControl label="首末图套装" value={brandSetId} onChange={setBrandSetId}
        options={[{ value: '', label: '不加首末图' }, ...observed.brandImageSets.map(set => ({ value: set.id, label: set.name }))]} />
      {brandAssets.length ? <div className="wechat-brand-assets-list">
        {brandAssets.map(asset => <label key={asset.id}>
          <input type="checkbox" checked={assetChecked(asset)} onChange={event => {
            const checked = event.target.checked;
            setAssetSelections(previous => ({ ...previous, [asset.id]: checked }));
          }} />
          {failedAssets.includes(asset.id) ? <span className="wechat-brand-asset-unavailable">预览暂不可用</span>
            : <img src={asset.src} alt="" loading="lazy" onError={() => setFailedAssets(previous => [...previous, asset.id])} />}
          <span>{asset.name}</span>
        </label>)}
      </div> : null}
    </fieldset> : null}
    <h3 className="wechat-layout-section-label">正文样式</h3>
    <SegmentedControl label="排版方式" value={choice} options={[{ value: 'template', label: '已有模板' }, { value: 'ai', label: 'AI 排版' }]}
      onChange={setChoice} />
    <p className="wechat-layout-hint">{choice === 'template'
      ? '选中模板后，点「整篇试排」预览，确认后再应用。'
      : '按内容稿与下方风格描述让模型生成排版；失败不会覆盖现有排版稿。'}</p>
    {groups.length ? <div className="wechat-image-layout"><span>{groups.map(run => `${run.items.length} 图组`).join(' · ')}</span></div> : null}
    {choice === 'template' ? <>
      {observed.loading && slowLibrary ? <p role="status">正在读取观察库，可先试用内置样式</p> : observed.error ? <p role="status">{observed.error}，可使用内置样式</p>
        : null}
      <div className="wechat-layout-templates">
        {observed.templates.map(item => card(item.id, item.name, item.styleIds.h2, item.base, <>
          {item.count > 1 ? `系列 · ${item.count} 篇 · ${item.sourceTitle}` : item.sourceAccount ? `${item.sourceAccount} · 推文观察库` : '推文观察库'}{item.imageGroup ? ' · 组图' : ''}
        </>))}
        {showPresets && WECHAT_THEMES.map(({ key, name }) => card('preset-' + key, name, THEME_PRESETS[key].h2, THEME_PRESETS[key], '内置样式'))}
      </div>
      {layoutSample && <a href={layoutSample.sourceUrl} target="_blank" rel="noreferrer">查看样稿原文</a>}
    </> : <div className="wechat-layout-brief">
      <label htmlFor="wechat-style-brief">想要什么风格？</label>
      <TextArea id="wechat-style-brief" aria-label="排版风格描述" value={brief} onChange={setBrief} rows={3} maxLength={1000}
        placeholder="黑白简洁的校园纪实风，导语稍突出，正文留白多一点。" />
      {aiBlockLimitExceeded && <p role="status">当前有 {source.doc.length} 个内容块。AI 排版最多支持 120 块，可切换到已有模板整篇试排。</p>}
    </div>}
    {finished && !pending ? <div className="news-generation-status" role="status"><IconSparkleAI /> AI 排版已完成，等待应用到当前内容稿
      <Button size="small" onClick={applyFinished}>试排 AI 结果</Button>
      <Button size="small" theme="borderless" onClick={() => void clearFinished(finished)}>忽略</Button></div> : null}
    {pending ? <div className="news-generation-status" role="status"><IconSparkleAI /> 正在从样式库匹配排版，内容稿保持不变
      <Button size="small" theme="borderless" disabled={submitting} onClick={discardPending}>取消这次 AI 排版</Button></div> : null}
    {error ? <p className="news-input-error" role="alert">{error}</p> : null}
    <div className="wechat-layout-actions"><Button size="small" theme="borderless" icon={<IconChevronLeft />} onClick={onBack}>返回内容稿</Button>
      {pending && error && !uncertain ? <Button disabled={submitting} onClick={() => submit(pending, true)}>重试同一任务</Button> : null}
      {choice === 'template' ? <Button type="primary" disabled={!current || Boolean(pending) || !templateConfig} onClick={() =>
        startTrial(templateLayout(source, templateConfig), observed.library, selectedAssets, 'template', brandSetId, layoutSample)}>整篇试排</Button>
        : <Button type="primary" icon={<IconSparkleAI />} disabled={!current || !brief.trim() || Boolean(pending) || submitting || aiBlockLimitExceeded} onClick={run}>AI 自动排版</Button>}
    </div>
    {active && trial && <Modal title="整篇试排" visible width={540} onCancel={() => setTrial(null)} footer={<>
      <Button onClick={() => setTrial(null)}>取消试排</Button>
      <Button type="primary" disabled={!current} onClick={() => {
        if (onApply(confirmed, candidate)) { if (trial.kind === 'ai') void clearFinished(trial.receipt); setTrial(null); }
      }}>使用此排版</Button></>}>
      <div className="wechat-trial-tools">
        {existing && <SegmentedControl label="试排对比" value={compare} onChange={setCompare}
          options={[{ value: 'current', label: '当前排版' }, { value: 'trial', label: '试排效果' }]} />}
        <label>主题色 <input type="color" value={accent} onChange={e => { setAccent(e.target.value); setCompare('trial'); }} /></label>
      </div>
      {base?.photoConflict && <p className="news-input-error" role="status">同一张照片或图题在两份稿件中都改过。本次试排采用内容稿版本；取消可保留现有排版。</p>}
      <article className="wechat-trial-article" aria-label="整篇试排效果"><h2>{preview.title}</h2><PreviewBody value={trialPreview} /></article>
    </Modal>}
  </section>;
}
