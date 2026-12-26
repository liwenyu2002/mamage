import React from 'react';
import { Modal, Toast } from './ui';
import VideoEditorModal from './VideoEditorModal';
import { copyText } from './utils/clipboard';
import { formatVideoSemanticTime } from './utils/videoTime';
import { collectVideoPublicationEvidence, initialVideoPublicationDraft, videoPublicationPlatforms as platforms,
  videoPublicationText, videoPublicationTopics } from './utils/videoPublication.mjs';
import {
  readVideoPublicationState, publicationHeadIds, samePublicationHeads, saveVideoPublicationDraft,
  readVideoPublicationRecovery, writeVideoPublicationRecovery, mergePublicationVersions,
} from './utils/videoPublicationDraft.mjs';
import { createClientRequestId } from './utils/clientRequestId';
import { downloadBlob } from './utils/downloadBlob';
import { getToken } from './services/sessionToken';
import VideoManuscriptSource from './VideoManuscriptSource';
import useVideoPublicationSync from './hooks/useVideoPublicationSync';
import './VideoPublication.css';

const evidenceLabels = { title: '片段标题', quote: '已选原话', caption: '成片字幕' };
const cloudStatus = {
  loading: '正在读取云端文案…', empty: '当前平台尚无云端文案', pending: '文案已保存在本机，待同步到云端',
  saving: '正在同步文案…', synced: '文案已同步到云端', unavailable: '云端文案暂不可用，可继续在本机编辑',
  'local-conflict': '请先处理本机文案，再同步云端', 'too-large': '文案超过每平台 256 KiB 的云端上限，已保存在本机',
};

function range(start, end) {
  return `${formatVideoSemanticTime(start, true)}–${formatVideoSemanticTime(end, true)}`;
}

function activityAlbumLabel(album) {
  return [album.title, album.sectionName || (album.sectionId ? `环节 ${album.sectionId}` : '整册')].join(' · ');
}

function describeReference(item) {
  if (item.activity) return ['活动报道', item.sourceTitle, item.sourceUrl,
    ...(item.activity.albums || []).map(activityAlbumLabel)].filter(Boolean).join(' · ');
  if (item.kind === 'manuscript') return ['稿件', item.sourceTitle, item.sourceVersion, item.sourceUrl].filter(Boolean).join(' · ');
  const timeline = `成片 ${range(item.start, item.end)} · ${evidenceLabels[item.kind]}`;
  if (item.kind !== 'quote') return timeline;
  return `${timeline} · 原片${item.source ? '《' + item.source + '》' : ''} ${range(item.sourceStart, item.sourceEnd)}`;
}

function sourceText(item) {
  return item.original || item.text;
}

function reviewedVersionLabel(cut) {
  if (!cut) return '未核对剪辑版本';
  return cut.version ? `剪辑 v${cut.version}` : '核对时的本机剪辑';
}

export default function VideoPublication({ storageKey, offsets, sources, spokenCaptions, previewCaptions,
  currentCut, currentCutLabel, IncomingPublication = VideoManuscriptSource, publicationContext, onClose }) {
  const evidence = React.useMemo(() => collectVideoPublicationEvidence({ offsets, sources, spokenCaptions, previewCaptions }),
    [offsets, sources, spokenCaptions, previewCaptions]);
  const [platform, setPlatform] = React.useState('wechat');
  const isXiaohongshu = platform === 'xiaohongshu';
  const initialDraft = React.useMemo(() => initialVideoPublicationDraft(evidence, { separateTitle: isXiaohongshu }), [evidence, isXiaohongshu]);
  const [starting] = React.useState(() => ({
    stored: readVideoPublicationState(storageKey), recovery: readVideoPublicationRecovery(storageKey),
  }));
  const [stored, setStored] = React.useState(starting.stored);
  const [writer] = React.useState(createClientRequestId);
  const [drafts, setDrafts] = React.useState(() => Object.fromEntries(Object.keys(platforms).map(key =>
    [key, starting.recovery[key]?.draft || starting.stored.heads[key]?.[0]?.draft])));
  const [unsaved, setUnsaved] = React.useState(() => Object.fromEntries(
    Object.keys(starting.recovery).map(key => [key, true])));
  const unsavedRef = React.useRef(unsaved);
  const expected = React.useRef(Object.fromEntries(Object.keys(platforms).map(key => [key,
    starting.recovery[key] ? starting.recovery[key].expected : publicationHeadIds(starting.stored, key)])));
  const unsavedPlatforms = Object.keys(unsaved);
  const [showEvidence, setShowEvidence] = React.useState(false);
  const [reviewing, setReviewing] = React.useState(false);
  const saved = drafts[platform];
  const hasCloudContext = Boolean(publicationContext?.scopeHeaders && getToken());
  const draft = typeof saved?.body === 'string' && typeof saved.topics === 'string'
    ? saved : { ...initialDraft, ...(!hasCloudContext && { reviewedCut: currentCut }) };
  const title = typeof draft.title === 'string' ? draft.title : '';
  const references = Array.isArray(draft.references) ? draft.references : [];
  const previousVersions = Array.isArray(draft.previousVersions) ? draft.previousVersions : [];
  const onCurrentCut = draft.reviewedCut?.fingerprint === currentCut.fingerprint;
  const output = videoPublicationText(draft);
  const topicCount = videoPublicationTopics(draft.topics).length;

  const hasUnsaved = unsavedPlatforms.length > 0;
  const remote = stored.heads[platform] || [];
  const needsChoice = stored.ok && (remote.length > 1 || !samePublicationHeads(expected.current[platform], publicationHeadIds(stored, platform)));
  const { states, sync } = useVideoPublicationSync({
    projectId: publicationContext?.projectId, scopeHeaders: publicationContext?.scopeHeaders,
    workspaceId: publicationContext?.workspaceId, storageKey,
    getLocal(target) {
      const state = readVideoPublicationState(storageKey);
      const [head] = state.heads[target] || [];
      return {
        head: head?.id, draft: head?.draft,
        blocked: Object.hasOwn(unsavedRef.current, target) ||
          !samePublicationHeads(expected.current[target], publicationHeadIds(state, target)),
      };
    },
    adopt: (target, next) => persist(target, next, { fromCloud: true }),
  });
  const cloud = states[platform];
  React.useEffect(() => {
    const refresh = () => setStored(readVideoPublicationState(storageKey));
    refresh();
    const onStorage = event => {
      if (!event.key || event.key.startsWith('mamage_video_publication_v1:')) refresh();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [storageKey]);

  React.useEffect(() => {
    if (!hasUnsaved) return undefined;
    const warn = event => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasUnsaved]);

  function persist(target, next, { resolution = false, fromCloud = false, syncEdit = true } = {}) {
    const base = resolution ? publicationHeadIds(stored, target) : expected.current[target];
    const result = saveVideoPublicationDraft(storageKey, target, next, {
      writer, expected: base, resolveConflict: resolution,
    });
    setStored(result.state);
    if (result.status === 'saved') {
      expected.current[target] = [result.id];
      writeVideoPublicationRecovery(storageKey, target, null);
      const remaining = { ...unsavedRef.current };
      delete remaining[target];
      unsavedRef.current = remaining;
      setUnsaved(remaining);
      if (fromCloud) setDrafts(current => ({ ...current, [target]: next }));
      else if (syncEdit) sync.current?.queue(target, result.id);
      return result.id;
    }
    if (fromCloud) return false;
    const recovery = resolution ? drafts[target] || draft : next;
    const backedUp = writeVideoPublicationRecovery(storageKey, target, { draft: recovery, expected: expected.current[target] });
    unsavedRef.current = { ...unsavedRef.current, [target]: backedUp };
    setUnsaved(unsavedRef.current);
    return false;
  }

  function update(patch, options) {
    const next = { ...draft, ...patch };
    setDrafts(current => ({ ...current, [platform]: next }));
    persist(platform, next, options);
  }

  function resolve(chosen) {
    Modal.confirm({
      title: '确认保留这份文案？',
      content: '选中的文案会成为当前稿，其他版本会留在历史文案中。',
      okText: '确认保留',
      cancelText: '继续比对',
      onOk: () => {
        const next = mergePublicationVersions(chosen, [draft, ...remote.map(item => item.draft)]);
        if (persist(platform, next, { resolution: true })) setDrafts(current => ({ ...current, [platform]: next }));
      },
    });
  }

  function backup() {
    const recovery = Object.fromEntries(unsavedPlatforms.map(key => [key, drafts[key]]));
    const blob = new Blob([JSON.stringify(recovery, null, 2)], { type: 'application/json' });
    downloadBlob(blob, '未保存发布文案.json');
  }

  function close() {
    const closePanel = () => { sync.current?.flush(); onClose(); };
    if (!hasUnsaved) return closePanel();
    const recoverable = unsavedPlatforms.every(key => unsaved[key]);
    Modal.confirm({
      title: '仍有未保存的文案',
      content: recoverable ? '副本可在本标签页刷新后恢复。关闭标签页前请保存或下载备份。'
        : '有修改只保留在页面中。关闭前可先下载备份，或继续编辑并重试保存。',
      okText: recoverable ? '保留标签页副本并关闭' : '关闭并放弃未备份修改',
      cancelText: '继续编辑',
      onOk: closePanel,
    });
  }

  function addEvidence(item) {
    update({ body: draft.body.trim() ? draft.body + '\n\n' + item.text : item.text, references: [...references, item] });
  }

  function appendManuscript({ text, sourceTitle, sourceUrl, sourceVersion, activity } = {}) {
    const excerpt = typeof text === 'string' ? text.trim() : '';
    if (!excerpt || ![sourceTitle, sourceUrl, sourceVersion].some(value => value != null && String(value).trim())) return false;
    addEvidence({
      kind: 'manuscript', text: excerpt, sourceTitle: String(sourceTitle ?? ''),
      sourceUrl: String(sourceUrl ?? ''), sourceVersion: String(sourceVersion ?? ''),
      ...(activity && { activity }),
    });
    return true;
  }

  function confirmCurrentCut() {
    const { previousVersions: _history, ...previous } = draft;
    update({ reviewedCut: currentCut, previousVersions: [...previousVersions, previous] });
    setReviewing(false);
  }

  async function copy(value, message) {
    try { await copyText(value); Toast.success(message); }
    catch (error) { Toast.warning(error.message || '请手动复制'); }
  }

  function copyReferences(items) {
    return copy(items.map(item => `${describeReference(item)}\n${sourceText(item)}`).join('\n\n'), '已复制文案出处');
  }

  function copyDraft(value, message) {
    if (!saved) update({}, { syncEdit: false });
    return copy(value, message);
  }

  return <VideoEditorModal visible title="发布文案" width={620} onCancel={close} okText={isXiaohongshu ? '复制正文与话题' : '复制文案'}
    okButtonProps={{ disabled: !output }}
    onOk={() => copyDraft(output, isXiaohongshu ? '已复制小红书正文与话题' : `已复制${platforms[platform]}文案`)}>
    <div className="ve-publication">
      <label>发布平台
        <select aria-label="发布平台" value={platform} onChange={event => { setPlatform(event.target.value); setReviewing(false); }}>
          {Object.entries(platforms).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select>
      </label>
      <div className="ve-publication-version">
        <small>{currentCutLabel}</small>
        <small role="status">{draft.reviewedCut
          ? `文案对应${reviewedVersionLabel(draft.reviewedCut)}${onCurrentCut ? ' · 与当前剪辑一致' : ' · 待复核'}`
          : '文案未核对剪辑版本'}</small>
        {!onCurrentCut && <button type="button" onClick={() => { setReviewing(true); setShowEvidence(true); }}>按当前片段重新核对</button>}
      </div>
      <div className="ve-publication-title">
        <label>标题
          <input aria-label="标题" value={title} onChange={event => update({ title: event.target.value })} />
        </label>
        <button type="button" disabled={!title.trim()} onClick={() => copyDraft(title.trim(), `已复制${platforms[platform]}标题`)}>复制标题</button>
      </div>
      <label>正文
        <textarea aria-label="正文" rows={6} value={draft.body} onChange={event => update({ body: event.target.value })} />
      </label>
      {IncomingPublication && <IncomingPublication key={platform} {...publicationContext} platform={platform}
        publicationTitle={title} onAdoptTitle={isXiaohongshu ? undefined : nextTitle => update({ title: nextTitle })} onAppend={appendManuscript} />}
      <label>话题
        <input aria-label="话题" value={draft.topics} onChange={event => update({ topics: event.target.value })} placeholder="#话题，可用空格分隔" />
      </label>
      <small>{[...draft.body.replace(/\s/gu, '')].length} 字 · {topicCount} 个话题</small>
      {cloud && cloud.phase !== 'conflict' && <div className="ve-publication-version">
        <small role="status">{cloudStatus[cloud.phase]}</small>
        {['pending', 'unavailable', 'local-conflict', 'too-large'].includes(cloud.phase) &&
          <button type="button" onClick={() => sync.current?.retry(platform)}>{cloud.phase === 'pending' ? '同步到云端' : '重试云同步'}</button>}
      </div>}
      {!publicationContext?.projectId && publicationContext?.scopeHeaders &&
        <small role="status">文案保存在本机，工程保存到云端后可同步。</small>}
      {cloud?.phase === 'conflict' && <section className="ve-publication-cloud-compare" aria-label="云端文案冲突">
        <small role="status">本机文案与云端版本不同，请比对后选择。</small>
        <div>
          <strong>本机文案</strong>
          {title && <p>{title}</p>}
          <p>{output || '正文为空'}</p>
          <button type="button" disabled={needsChoice || Object.hasOwn(unsaved, platform)}
            onClick={() => sync.current?.choose(platform, 'local')}>保留本机并同步</button>
        </div>
        <div>
          <strong>云端文案</strong>
          {cloud.item ? <>
            {cloud.item.draft.title && <p>{cloud.item.draft.title}</p>}
            <p>{videoPublicationText(cloud.item.draft) || '正文为空'}</p>
            <button type="button" disabled={needsChoice || Object.hasOwn(unsaved, platform)}
              onClick={() => sync.current?.choose(platform, 'remote')}>采用云端文案</button>
          </> : <p>云端暂无此平台文案。</p>}
        </div>
      </section>}
      {!stored.ok && <small role="status">本机草稿暂不可读，已有文案不会被覆盖。</small>}
      {hasUnsaved && <div className="ve-publication-version">
        <small role="status">{unsavedPlatforms.map(key => platforms[key]).join('、')}文案未保存到本机。</small>
        <button type="button" onClick={() => unsavedPlatforms.forEach(key => persist(key, drafts[key]))}>重试保存</button>
        <button type="button" onClick={backup}>下载未保存文案备份</button>
      </div>}
      {needsChoice && <div className="ve-publication-version">
        <small role="status">本平台有其他标签页的更新或未确认的已保存版本。请比对后选择。</small>
        <button type="button" onClick={() => resolve(draft)}>保留此标签页文案</button>
        {remote.length > 0 && <details>
          <summary>查看已保存版本（{remote.length}）</summary>
          <ul>{remote.map((item, index) => <li key={item.id}>
            <small>{reviewedVersionLabel(item.draft.reviewedCut)}</small>
            {item.draft.title && <p>{item.draft.title}</p>}
            <p>{videoPublicationText(item.draft)}</p>
            <button type="button" onClick={() => resolve(item.draft)}>采用已保存版本 {index + 1}</button>
          </li>)}</ul>
        </details>}
      </div>}
      {references.length > 0 && <details>
        <summary>文案出处（{references.length}）</summary>
        <small>以下是加入文案时记录的时间。</small>
        <ul>{references.map((item, index) => <li key={index}>
          <small>{describeReference(item)}</small><p>{sourceText(item)}</p>
          {publicationContext?.onLoadActivityAlbum && item.activity?.albums?.map(album =>
            <button type="button" key={album.projectId} disabled={publicationContext.loadingActivityAlbum}
              onClick={() => publicationContext.onLoadActivityAlbum(item.activity.eventId, album)}>
              载入{activityAlbumLabel(album)}的视频
            </button>)}
        </li>)}</ul>
        <button type="button" onClick={() => copyReferences(references)}>复制出处</button>
      </details>}
      {evidence.length > 0 && <details open={showEvidence} onToggle={event => setShowEvidence(event.currentTarget.open)}>
        <summary>从成片补充</summary>
        {showEvidence && <ul>{evidence.map((item, index) => <li key={index}>
          <small>{describeReference(item)}</small>
          <p>{sourceText(item)}</p>
          {item.original && item.original !== item.text && <p>校对稿：{item.text}</p>}
          {item.clipped && <small>原话有裁切，加入前请核对。</small>}
          <button type="button" disabled={title.trim() === item.text || draft.body.includes(item.text)} onClick={() => addEvidence(item)}>加入正文</button>
        </li>)}</ul>}
      </details>}
      {reviewing && <div className="ve-publication-version">
        <small>请对照当前片段核对正文与出处。确认后保留现有文字，并留下旧文案副本。</small>
        <button type="button" onClick={confirmCurrentCut}>确认已核对当前剪辑</button>
      </div>}
      {previousVersions.length > 0 && <details>
        <summary>历史文案</summary>
        <ul>{previousVersions.slice().reverse().map((item, index) => <li key={index}>
          <small>{reviewedVersionLabel(item.reviewedCut)}</small>
          {item.title && <p>{item.title}</p>}
          <p>{videoPublicationText(item)}</p>
          {item.title && <button type="button" onClick={() => copy(item.title, '已复制旧版标题')}>复制旧版标题</button>}{' '}
          {videoPublicationText(item) && <button type="button" onClick={() => copy(videoPublicationText(item), '已复制旧版文案')}>复制旧版文案</button>}{' '}
          {item.references?.length > 0 && <button type="button" onClick={() => copyReferences(item.references)}>复制旧版出处</button>}
        </li>)}</ul>
      </details>}
    </div>
  </VideoEditorModal>;
}
