import deferredDialog from './ui/deferredDialog';
import { PublicationHandoff } from './PublicationHandoff';
import { getNavigation } from './utils/navigation';
import { videoPublicationPlatforms } from './utils/videoPublicationPlatforms.mjs';
import { revisedQuoteTexts } from './utils/videoPublicationEdits.mjs';
import { publicationCheckpoint, publicationEvidenceForProject } from './utils/videoPublicationReceipt.mjs';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { getVideoTranscript } from '../../server/lib/editor_shared/videoEvidence.mjs';
import { canReconnectVideoSource, videoSourceIdentity } from './utils/videoSourceIdentity.mjs';
import { buildOffsets, captionRange, clamp, clipDuration, clipFraming, isCaptionAtTail, renderLimitMessage, tailCaptionRange, timelineDuration, timelineItemIndex, trackClips, transcriptCaptions, videoCanvas, videoCaptionSegments } from '../../server/lib/editor_shared/videoTimeline.mjs';
import VideoPreview from './VideoPreview';
import useVideoRenderHistory from './useVideoRenderHistory';
import useDeferredComponent from './ui/useDeferredComponent';
import { changedCreationReceipt, createClientRequestId } from './utils/clientRequestId';
import { downloadBlob } from './utils/downloadBlob.js';
import { promoteVideoPublicationDraft, readVideoPublicationState, videoPublicationKey } from './utils/videoPublicationDraft.mjs';
import { useVideoRenderSubmission } from './hooks/useVideoRenderSubmission';
import {
  videoCutFingerprint, videoRenderHistoryKey, readVideoRenderHistory, rememberVideoRender,
  isActiveVideoRender, readActiveVideoRender, rememberActiveVideoRender, forgetActiveVideoRender,
} from './utils/videoDeliveryVersion.mjs';
import { mapConcurrent } from '../../server/lib/editor_shared/mapConcurrent.mjs';
import { getMediaThumbnail, getMediaKind } from './utils/photoMedia';
import { readPhotoTags } from './utils/photoTags';
import { getPhotoTimelineSectionId } from './utils/albumTimeline';
import { readVideoActivityAlbums } from './utils/videoActivitySources';
import React from 'react';
import { videoAnalysisLabel, visualAnalysisStatus } from './utils/videoAnalysis';
import useAlbumPages from './useAlbumPages';
import { Modal, Toast } from './ui';
import { readDraftSnapshot } from './utils/localDraftSnapshot';
import { videoDraftSlot } from './utils/videoDraftSlot';
import {
  requestRoughCut,
  uploadVideoAsset,
  confirmVideoAsset,
  analyzeVideoAsset,
  listVideoAssets,
  probeVideoAssetAudio,
  listVideoProjects,
  createVideoProject,
  getVideoProject,
  updateVideoProject,
  getVideoRender,
  cancelVideoRender,
  listProductionProjectMedia,
} from './services/videoEditorService';
import './VideoEditor.css';

const loadRenderCopy = () => import(/* webpackChunkName: "video-render-copy" */ './VideoRenderPublications');
const VideoTranscriptCut = deferredDialog(() => import(/* webpackChunkName: "video-inspector" */ './VideoTranscriptCut'), '按原话选段');
const VideoTrackEditor = deferredDialog(() => import(/* webpackChunkName: "video-inspector" */ './VideoTrackEditor'), '编辑轨道');
const VideoSourceReconnect = deferredDialog(() => import(/* webpackChunkName: "video-inspector" */ './VideoSourceReconnect'), '重连素材');

const RenderDetails = React.memo(function RenderDetails({ job, id }) {
  const finished = job.finishedAt && new Date(job.finishedAt);
  const time = finished && Number.isFinite(finished.getTime()) ? finished.toLocaleString('zh-CN') : '完成时间未知';
  const count = job.options?.publicationCount;
  return <small className="ve-render-meta" id={id}>
    {time} · {Number.isSafeInteger(count) && count >= 0 ? `随片文案 ${count} 份` : '文案份数未知'}
  </small>;
});

function RenderDelivery({ job, focusRequest, ...props }) {
  const count = job.status === 'completed' && job.options?.publicationCount;
  const hasCopy = count > 0;
  const { Component, failed, loading, retry } = useDeferredComponent(loadRenderCopy, hasCopy);
  const actions = React.useRef(null);
  React.useLayoutEffect(() => {
    const group = actions.current;
    if (focusRequest.current === job.id) {
      focusRequest.current = null;
      group.focus();
    }
    // A slow chunk must not steal focus after the user has moved on.
    if (document.activeElement === group) group.querySelector(hasCopy ? 'button' : 'a')?.focus();
  }, [job.id, hasCopy, Component, failed, focusRequest]);

  return <div ref={actions} className="ve-render-actions" tabIndex={-1}>
    <a href={job.outputUrl} download>下载 MP4</a>
    {hasCopy && (Component ? <Component {...props} jobId={job.id} count={count} cut={job.options.submission?.cut} />
      : failed ? <button type="button" onClick={retry}>重新加载随片文案</button>
        : loading && <span role="status">正在加载随片文案…</span>)}
  </div>;
}

const LEGACY_PROJECT_KEY = 'mamage_video_editor_project_v1';
const DEFAULT_BRIEF = '提炼活动亮点，开头快速吸引注意，中段交代过程，结尾自然收束。';
const STYLE_OPTIONS = [
  { key: 'balanced', label: '均衡叙事' },
  { key: 'dynamic', label: '快节奏' },
  { key: 'documentary', label: '纪实' },
  { key: 'social', label: '社交短视频' },
];

function uid(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatTime(value, withFrames = false) {
  const seconds = Math.max(0, Number(value) || 0);
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  const frames = Math.floor((seconds % 1) * 25);
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}${withFrames ? `:${String(frames).padStart(2, '0')}` : ''}`;
}

function isBlankClip(clip) {
  return Boolean(clip && clip.kind === 'blank');
}

function normalizeClipTransitions(clips) {
  return clips.map((clip, index) => ({
    ...clip,
    transition: index === 0 ? 'none' : (!clip.transition || clip.transition === 'none' ? 'cut' : clip.transition),
  }));
}

function readVideoFile(file, signal) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    const fail = () => {
      release();
      URL.revokeObjectURL(url);
      reject(new Error('无法读取视频：' + file.name));
    };
    const timer = setTimeout(fail, 15000);
    function release() {
      clearTimeout(timer);
      signal.removeEventListener('abort', fail);
      video.onloadedmetadata = video.onerror = null;
      video.removeAttribute('src');
      video.load();
    }
    video.preload = 'metadata';
    video.onloadedmetadata = () => {
      const source = { id: uid('source'), name: file.name, url, duration: Number.isFinite(video.duration) ? video.duration : 0,
        width: video.videoWidth, height: video.videoHeight, size: file.size, type: file.type || 'video/mp4', origin: 'local', offline: false };
      release();
      resolve(source);
    };
    video.onerror = fail;
    signal.addEventListener('abort', fail, { once: true });
    video.src = url;
  });
}

function projectIdentity(project) {
  return String((project && (project.id ?? project.projectId)) || '');
}

function projectLabel(project) {
  return String((project && (project.projectName || project.name || project.title)) || `项目 ${projectIdentity(project)}`);
}

function isProductionVideo(item) {
  return Boolean(item?.playbackUrl) || getMediaKind(item) === 'video';
}

function normalizeProductionVideo(item, project) {
  const photoId = String((item && (item.id ?? item.photoId)) || uid('production-media'));
  const projectId = projectIdentity(project) || String(item.projectId || '');
  const url = item.playbackUrl || item.url || item.publicDownloadUrl || '';
  const analysis = item.videoAnalysis || item.video_analysis || item.analysis || null;
  const analyzedDuration = analysis?.coverage?.complete ? analysis.coverage.duration : 0;
  const duration = Number(item.duration || item.durationSeconds || item.videoDuration || item.metadata?.duration || analyzedDuration) || 0;
  return {
    id: `production-${projectId}-${photoId}`,
    productionPhotoId: photoId,
    productionProjectId: projectId,
    productionProjectName: projectLabel(project),
    name: String(item.title || item.name || item.originalFilename || `视频 ${photoId}`),
    url,
    serverUrl: url,
    thumbUrl: getMediaThumbnail(item, 'video') || '',
    processingStatus: item.playbackUrl ? null : item.processingStatus || item.processing_status || null,
    duration,
    width: Number(item.width || item.videoWidth || (item.metadata && item.metadata.width)) || 0,
    height: Number(item.height || item.videoHeight || (item.metadata && item.metadata.height)) || 0,
    size: Number(item.size || item.fileSize) || 0,
    type: item.mimeType || item.type || 'video/mp4',
    tags: readPhotoTags(item.tags),
    description: item.description || '',
    timelineSectionName: item.timelineSectionName || '',
    photographerName: item.photographerName || '',
    createdAt: item.createdAt || '',
    aiScore: item.aiScore,
    aiQuality: item.aiQuality,
    analysis,
    origin: 'production',
    remote: true,
    offline: !url,
  };
}

function hydrateRemoteVideoMetadata(source, signal) {
  if (!source.url || source.duration > 0 || signal.aborted) return Promise.resolve(source);
  return new Promise((resolve) => {
    const video = document.createElement('video');
    let settled = false;
    const finish = (patch = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      video.onloadedmetadata = video.onerror = null;
      video.removeAttribute('src');
      video.load();
      resolve({ ...source, ...patch });
    };
    const onAbort = () => finish();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(onAbort, 15000);
    video.preload = 'metadata';
    video.muted = true;
    video.onloadedmetadata = () => finish({
      duration: Number.isFinite(video.duration) ? video.duration : source.duration,
      width: video.videoWidth || source.width,
      height: video.videoHeight || source.height,
    });
    video.onerror = () => finish();
    video.src = source.url;
  });
}

async function readVideoAlbums(albums, headers, signal) {
  return mapConcurrent(albums, 4, async project => {
    try {
      const media = await listProductionProjectMedia(projectIdentity(project), { headers, signal });
      const { activitySectionId, ...sourceProject } = project;
      const videos = media.filter(item => isProductionVideo(item) &&
        (activitySectionId == null || getPhotoTimelineSectionId(item) === String(activitySectionId)));
      return { project: sourceProject, videos: videos.map(item => normalizeProductionVideo(item, sourceProject)) };
    } catch (error) {
      if (signal.aborted) throw error;
      return { project, error };
    }
  }, signal);
}

async function refreshProjectMedia(sources, albums, headers, signal) {
  const hasAlbumSources = albums.length && sources.some(source => source.productionPhotoId);
  const [assetResponse, refreshed] = await Promise.all([
    sources.some(source => source.assetId) ? listVideoAssets(headers, { signal }).catch(() => null) : null,
    hasAlbumSources ? readVideoAlbums(albums, headers, signal) : [],
  ]);
  const assets = new Map((assetResponse?.assets || []).map(asset => [String(asset.assetId || asset.id), asset]));
  const albumVideos = new Map(refreshed.flatMap(album => (album.videos || []).map(video => [video.productionPhotoId, video])));
  return sources.map(source => {
    const albumVideo = albumVideos.get(String(source.productionPhotoId || ''));
    if (albumVideo) return { ...source, ...albumVideo, id: source.id, duration: albumVideo.duration || source.duration };
    const asset = assets.get(String(source.assetId || ''));
    const url = asset?.url || source.serverUrl || source.url || '';
    return { ...source, ...asset, id: source.id, assetId: source.assetId, url, serverUrl: url, offline: !url };
  });
}

function serializableProject(project) {
  const serializedSources = project.sources.map((source) => ({
    ...source,
    url: source.serverUrl || (source.url && !source.url.startsWith('blob:') ? source.url : ''),
    offline: !(source.assetId || source.productionPhotoId || (source.url && !source.url.startsWith('blob:'))),
  }));
  return {
    version: 2,
    name: project.name,
    aspectRatio: project.aspectRatio,
    canvas: { aspectRatio: project.aspectRatio, fps: 25 },
    sources: serializedSources,
    clips: project.clips,
    tracks: [
      { id: 'V1', type: 'video', primary: true, name: '主视频', clips: project.clips },
      { id: 'A1', type: 'audio', name: '背景音频', clips: project.audioClips || [] },
      { id: 'T1', type: 'caption', name: '字幕', clips: project.captions || [] },
    ],
    audioClips: project.audioClips || [],
    captions: project.captions,
    productionProjects: project.productionProjects || [],
    ai: {
      brief: (project.ai && project.ai.brief) || DEFAULT_BRIEF,
      targetDuration: Number(project.ai && project.ai.targetDuration) || 45,
      style: (project.ai && project.ai.style) || 'balanced',
    },
    serverProjectId: project.projectId || null,
    updatedAt: new Date().toISOString(),
  };
}

function hasUnsyncedTimelineMedia({ clips, audioClips, sources }) {
  const synced = new Set(sources.filter(source => source.assetId || source.productionPhotoId).map(source => source.id));
  return [...clips, ...audioClips].some(clip => !isBlankClip(clip) && !synced.has(clip.sourceId));
}

function projectFingerprint(project) {
  const snapshot = { ...project };
  delete snapshot.updatedAt;
  delete snapshot.serverProjectId;
  return JSON.stringify(snapshot);
}

function ScopedVideoEditor({ userId, workspaceId, IncomingPublication, incoming, activityIntent, publicationIntent, onDismiss }) {
  const draftKey = `mamage_video_editor_project_v2:${userId}:${workspaceId || 'legacy'}`;
  const draftSlot = React.useMemo(() => videoDraftSlot(draftKey), [draftKey]);
  const [tabOnly, setTabOnly] = React.useState(false);
  const scopeHeaders = React.useMemo(() => workspaceHeaders(workspaceId), [workspaceId]);
  const [legacyAvailable, setLegacyAvailable] = React.useState(() => {
    const { draft } = readDraftSnapshot(LEGACY_PROJECT_KEY);
    return Array.isArray(draft?.clips) && Boolean(draft.serverProjectId || draft.clips.length || draft.sources?.length
      || draft.captions?.length || draft.name && draft.name !== '未命名视频工程');
  });
  const generation = React.useRef(0);
  const projectWork = React.useRef(null);
  const workSignal = React.useCallback(() => {
    if (!projectWork.current || projectWork.current.signal.aborted) projectWork.current = new AbortController();
    return projectWork.current.signal;
  }, []);
  const cloudVersion = React.useRef(null);
  const creationKey = React.useRef(null);
  const unstartedPublication = React.useRef(null);
  const [conflict, setConflict] = React.useState('');
  const loadRequest = React.useRef(0);

  const previewRef = React.useRef(null);
  const fileInputRef = React.useRef(null);
  const reconnectInputRef = React.useRef(null);
  const reconnectTarget = React.useRef(null);
  const readingFiles = React.useRef(null);
  const [reconnectPrompt, setReconnectPrompt] = React.useState(null);
  const sourcesRef = React.useRef([]);
  const [projectName, setProjectName] = React.useState('未命名视频工程');
  const [sources, setSources] = React.useState([]);
  const [burnCaptions, setBurnCaptions] = React.useState(false);
  const [audioProbe, setAudioProbe] = React.useState(null);
  const [restoredPlayback, setRestoredPlayback] = React.useState(null);
  const playbackSources = React.useMemo(() => restoredPlayback ? sources.map(source => {
    const playback = restoredPlayback.get(source.id);
    return playback && playback.savedUrl === source.url ? {
      ...source, url: playback.url, offline: !playback.url,
      processingStatus: playback.processingStatus, duration: playback.duration || source.duration,
    } : source;
  }) : sources, [sources, restoredPlayback]);
  const [clips, setClips] = React.useState([]);
  const [audioClips, setAudioClips] = React.useState([]);
  const [captions, setCaptions] = React.useState([]);
  const [transcriptId, setTranscriptId] = React.useState(null);
  const transcriptSource = playbackSources.find(source => source.id === transcriptId);
  const [trackEdit, setTrackEdit] = React.useState(null);
  const [publicationScope, setPublicationScope] = React.useState(null);
  const publicationHandoff = React.useContext(PublicationHandoff);
  const [publicationPlatform, setPublicationPlatform] = React.useState('wechat');
  const [PublicationPanel, setPublicationPanel] = React.useState(null);
  const [captionDraft, setCaptionDraft] = React.useState('');
  const captionKey = draftKey + ':caption-input';
  const captionPosition = React.useRef(null);
  const [captionAtRisk, setCaptionAtRisk] = React.useState(false);
  const [selectedSourceId, setSelectedSourceId] = React.useState(null);
  const [selectedClipId, setSelectedClipId] = React.useState(null);
  const [playhead, setPlayhead] = React.useState(0);
  const [isPlaying, setIsPlaying] = React.useState(false);
  const [zoom, setZoom] = React.useState(14);
  const [aspectRatio, setAspectRatio] = React.useState('16:9');
  const [draggedClipId, setDraggedClipId] = React.useState(null);
  const [draggedSourceId, setDraggedSourceId] = React.useState(null);
  const [trimmingClipId, setTrimmingClipId] = React.useState(null);
  const [timelineDropIndex, setTimelineDropIndex] = React.useState(null);
  const [brief, setBrief] = React.useState(DEFAULT_BRIEF);
  const [targetDuration, setTargetDuration] = React.useState(45);
  const [editStyle, setEditStyle] = React.useState('balanced');
  const [aiBusy, setAiBusy] = React.useState(false);
  const [aiResult, setAiResult] = React.useState(null);
  const [savedAt, setSavedAt] = React.useState('');
  const [autoSaveStatus, setAutoSaveStatus] = React.useState('idle');
  const [saveCheck, recheckAutoSave] = React.useReducer(value => value + 1, 0);
  const [projectId, setProjectId] = React.useState(null);
  const [projects, setProjects] = React.useState([]);
  const [selectedProjects, setSelectedProjects] = React.useState([]);
  const [sourceProjects, setSourceProjects] = React.useState([]);
  const [projectPickerOpen, setProjectPickerOpen] = React.useState(false);
  const [projectSearch, setProjectSearch] = React.useState('');
  const removeSelectedAlbum = id => setSelectedProjects(items => items.filter(item => projectIdentity(item) !== id));
  const albumPages = useAlbumPages(projectSearch, { enabled: projectPickerOpen, headers: scopeHeaders });
  const [projectImportBusy, setProjectImportBusy] = React.useState(false);
  const [cloudBusy, setCloudBusy] = React.useState(false);
  const [uploadingCount, setUploadingCount] = React.useState(0);
  const [renderJob, setRenderJob] = React.useState(null);
  const renderReviews = React.useRef(new Map());
  const [localRenderEntries, setLocalRenderEntries] = React.useState([]);
  const [selectedRender, setSelectedRender] = React.useState(null);
  const renderViewRequest = React.useRef(0);
  const renderFocus = React.useRef(null);
  const historyId = React.useId();
  const renderKey = videoRenderHistoryKey(userId, workspaceId, projectId);
  const renderEpoch = generation.current;
  const renderJobId = renderJob?.id ?? null;
  const checkingRender = renderJob?.status === 'checking';
  const renderBusy = checkingRender || isActiveVideoRender(renderJob);
  const cloudRenders = useVideoRenderHistory(projectId, renderEpoch, scopeHeaders,
    renderJob?.status === 'completed' && !renderJob.legacyRestored ? renderJob : null);
  const legacyRenderHistory = cloudRenders.status === 'legacy';
  const renderHistory = legacyRenderHistory ? localRenderEntries.slice().reverse() : cloudRenders.jobs;
  const selectedCloudJob = cloudRenders.jobs.find(job => job.id === selectedRender?.id);
  const previewRender = legacyRenderHistory && selectedRender?.legacyRestored ? selectedRender : selectedCloudJob;
  const shownRender = previewRender || (!checkingRender && !cloudRenders.accessDenied ? renderJob : null);
  const [history, setHistory] = React.useState([]);
  const [future, setFuture] = React.useState([]);
  const projectIdRef = React.useRef(null);
  const savePromiseRef = React.useRef(null);
  const { submit: submitRender, pending: pendingRender } = useVideoRenderSubmission(renderKey);
  const renderSubmission = React.useRef(null);
  const lastServerFingerprintRef = React.useRef('');
  const autoSaveMountedRef = React.useRef(false);
  const skipAutoSaveRef = React.useRef(false);
  const editDialog = React.useRef(0);
  React.useLayoutEffect(() => {
    if (trackEdit || publicationScope || transcriptId || reconnectPrompt) editDialog.current++;
  }, [trackEdit, publicationScope, transcriptId, reconnectPrompt]);

  React.useEffect(() => { sourcesRef.current = sources; }, [sources]);
  React.useEffect(() => { projectIdRef.current = projectId; }, [projectId]);
  React.useEffect(() => () => {
    generation.current++;
    projectWork.current?.abort();
    sourcesRef.current.forEach((source) => {
      if (source.url && source.url.startsWith('blob:')) URL.revokeObjectURL(source.url);
    });
  }, []);

  const restoreProject = React.useCallback((saved, restoredSources, synced, fromSlot = false) => {
    generation.current++; savePromiseRef.current = null;
    projectWork.current?.abort();
    setAiBusy(false); setProjectImportBusy(false); setUploadingCount(0);
    setProjectPickerOpen(false); setProjectSearch(''); setIsPlaying(false); setTrackEdit(null); setTranscriptId(null); setCaptionDraft('');
    setPublicationScope(null);
    setBurnCaptions(false);
    setReconnectPrompt(null);
    reconnectTarget.current = null;
    setRestoredPlayback(null);
    for (const source of sourcesRef.current) if (source.url?.startsWith('blob:')) URL.revokeObjectURL(source.url);
    skipAutoSaveRef.current = { status: synced ? 'saved' : 'local', fromSlot };
    const id = saved.serverProjectId || null;
    cloudVersion.current = id && Number.isSafeInteger(saved.cloudVersion) ? saved.cloudVersion : null;
    creationKey.current = id ? null : saved.creationKey || null;
    unstartedPublication.current = null;
    setConflict(saved.conflict || (id && !cloudVersion.current ? 'changed' : ''));
    projectIdRef.current = id;
    setProjectId(id);
    setProjectName(saved.name || '未命名视频工程');
    setAspectRatio(saved.aspectRatio || saved.canvas?.aspectRatio || '16:9');
    setSources(restoredSources || (Array.isArray(saved.sources) ? saved.sources.map(source => ({
      ...source, url: source.url || '', serverUrl: source.url || '',
      uploadPhase: source.pendingUploadSession ? 'unconfirmed' : source.uploadPhase,
      offline: !(source.assetId || source.productionPhotoId || source.url),
    })) : []));
    const clips = trackClips(saved, 'video');
    setClips(clips);
    setAudioClips(trackClips(saved, 'audio'));
    setCaptions(trackClips(saved, 'caption'));
    setBrief(saved.ai?.brief || DEFAULT_BRIEF);
    setTargetDuration(Number(saved.ai?.targetDuration) || 45);
    setEditStyle(saved.ai?.style || 'balanced');
    const restored = Array.isArray(saved.productionProjects) ? saved.productionProjects : [];
    setSourceProjects(restored);
    setSelectedProjects(restored.filter(projectIdentity));
    setSelectedClipId(clips[0]?.id || null);
    setSelectedSourceId(null); setHistory([]); setFuture([]); setPlayhead(0); setRenderJob(null); setAiResult(null);
    setSelectedRender(null); setLocalRenderEntries([]);
    renderReviews.current.clear();
    setSavedAt(saved.updatedAt || '');
    setCloudBusy(false);
  }, []);

  React.useLayoutEffect(() => {
    const id = readActiveVideoRender(renderKey);
    if (id) setRenderJob(current => current || { id, status: 'checking' });
  }, [renderKey, renderEpoch]);

  React.useEffect(() => {
    if (!legacyRenderHistory || !renderKey) return;
    const stored = readVideoRenderHistory(renderKey);
    setLocalRenderEntries(current => [...new Map([...stored, ...current].map(entry => [entry.id, entry])).values()]);
  }, [legacyRenderHistory, renderKey]);

  React.useEffect(() => {
    const draft = draftSlot.read();
    const valid = Array.isArray(draft?.clips) || Array.isArray(draft?.tracks);
    if (valid) {
      restoreProject(draft, null, draft.cloudSynced === true, true);
      setTabOnly(draftSlot.isolated && !draft.cloudSynced);
    }
    try {
      const input = JSON.parse(sessionStorage.getItem(captionKey));
      if (input?.id === (draft?.serverProjectId || null) && typeof input.text === 'string' && input.text.trim()) {
        captionPosition.current = valid ? clamp(input.at, 0, timelineDuration(trackClips(draft, 'video'))) : 0;
        setCaptionDraft(input.text);
        setPlayhead(captionPosition.current);
      }
    } catch { /* A missing scratch line cannot prevent opening the project. */ }
    if (!valid) return;
    const savedSources = Array.isArray(draft.sources) ? draft.sources : [];
    if (!savedSources.some(source => source.assetId || source.productionPhotoId)) return;
    const albums = Array.isArray(draft.productionProjects) ? draft.productionProjects : [];
    const signal = workSignal();
    refreshProjectMedia(savedSources, albums, scopeHeaders, signal).then(refreshed => {
      if (signal.aborted) return;
      // Refresh playback without treating a signed URL change as a project edit.
      setRestoredPlayback(new Map(refreshed.map((source, index) => [source.id, {
        savedUrl: savedSources[index].url || '', url: source.url,
        processingStatus: source.processingStatus, duration: source.duration,
      }])));
    }).catch(() => {});
  }, [draftSlot, captionKey, restoreProject, scopeHeaders, workSignal]);

  // Keep the uncommitted cue in this tab, outside the timeline, export and
  // cloud autosave. Re-key it if the first cloud receipt arrives while typing.
  React.useLayoutEffect(() => {
    if (captionPosition.current === null) return;
    try {
      if (captionDraft.trim()) {
        sessionStorage.setItem(captionKey, JSON.stringify({ id: projectId, text: captionDraft, at: captionPosition.current }));
      } else {
        sessionStorage.removeItem(captionKey);
        captionPosition.current = null;
      }
      setCaptionAtRisk(false);
    } catch { setCaptionAtRisk(Boolean(captionDraft.trim())); }
  }, [captionDraft, captionKey, projectId]);

  React.useEffect(() => {
    let active = true;
    listVideoProjects(scopeHeaders).then(response => {
      if (!active) return;
      // A slow initial list cannot undo a new project or a rename just acknowledged.
      setProjects(current => {
        const ids = new Set(current.map(item => String(item.id)));
        return current.concat((response.projects || []).filter(item => !ids.has(String(item.id))));
      });
    }).catch(() => {});
    return () => { active = false; };
  }, [scopeHeaders]);


  const updateRender = React.useCallback(job => {
    if (generation.current !== renderEpoch || projectIdRef.current !== projectId) return false;
    if (String(job?.id) !== String(renderJobId) || String(job?.projectId) !== String(projectId)) {
      forgetActiveVideoRender(renderKey, renderJobId);
      setRenderJob(current => current?.id === renderJobId ? null : current);
      Toast.warning(job ? '无法核对当前工程的导出任务' : '当前无法访问这次导出');
      return false;
    }
    if (!isActiveVideoRender(job)) {
      if (!['completed', 'failed', 'canceled'].includes(job.status)) throw Error('无法核对导出状态');
      forgetActiveVideoRender(renderKey, renderJobId);
    }
    setRenderJob(current => {
      if (current?.id !== renderJobId || !(isActiveVideoRender(current) || current.status === 'checking')) return current;
      const options = job.options ?? current.options;
      const cut = options?.submission?.cut;
      const localCut = current.localCut ?? (cut && { id: job.id, version: options.projectVersion, fingerprint: cut });
      return { ...job, options, localCut, legacyRestored: current.legacyRestored };
    });
    return true;
  }, [renderEpoch, renderKey, renderJobId, projectId]);

  React.useEffect(() => {
    // A denied history preview can be retried. Only the job endpoint can
    // invalidate this pointer, including when a different delivery was open.
    if (!renderJobId || !renderBusy || cloudRenders.accessDenied) return;
    let active = true, timer;
    const poll = async () => {
      try {
        const { job } = await getVideoRender(renderJobId, scopeHeaders);
        if (!active || !updateRender(job)) return;
        if (job.status === 'completed') Toast.success('视频导出完成');
        if (job.status === 'failed') Toast.error(job.error || '视频导出失败');
        if (!isActiveVideoRender(job)) return;
      } catch (error) {
        if (!active || generation.current !== renderEpoch) return;
        if ([401, 403, 404].includes(error.status) || error.code === 'AUTH_SESSION_CHANGED') {
          updateRender(null);
          return;
        }
      }
      if (active) timer = setTimeout(poll, 1500);
    };
    if (checkingRender) poll();
    else timer = setTimeout(poll, 1500);
    return () => { active = false; clearTimeout(timer); };
  }, [renderJobId, renderBusy, checkingRender, renderKey, renderEpoch, scopeHeaders, updateRender, cloudRenders.accessDenied]);

  const snapshot = React.useCallback(() => ({ clips, audioClips, captions }), [clips, audioClips, captions]);
  const snapshotRef = React.useRef(snapshot);
  React.useLayoutEffect(() => { snapshotRef.current = snapshot; }, [snapshot]);
  const pushHistory = React.useCallback(() => {
    const current = snapshotRef.current();
    setHistory((items) => [...items.slice(-49), current]);
    setFuture([]);
  }, []);
  const undo = React.useCallback(() => {
    if (!history.length) return;
    const previous = history[history.length - 1];
    setFuture((items) => [snapshot(), ...items].slice(0, 50));
    setHistory((items) => items.slice(0, -1));
    setClips(previous.clips); setAudioClips(previous.audioClips); setCaptions(previous.captions);
    setSelectedClipId(previous.clips[0] ? previous.clips[0].id : null);
  }, [history, snapshot]);
  const redo = React.useCallback(() => {
    if (!future.length) return;
    const next = future[0];
    setHistory((items) => [...items.slice(-49), snapshot()]);
    setFuture((items) => items.slice(1));
    setClips(next.clips); setAudioClips(next.audioClips); setCaptions(next.captions);
    setSelectedClipId(next.clips[0] ? next.clips[0].id : null);
  }, [future, snapshot]);

  const offsets = React.useMemo(() => buildOffsets(clips), [clips]);
  const duration = offsets.at(-1)?.end || 0;
  const spokenCaptions = React.useMemo(() => transcriptCaptions(offsets), [offsets]);
  const previewCaptions = React.useMemo(() => videoCaptionSegments(captions, spokenCaptions, duration), [captions, spokenCaptions, duration]);
  const renderLimit = React.useMemo(() => renderLimitMessage({ clips, audioClips, captions }), [clips, audioClips, captions]);
  const hasUnrenderableClips = React.useMemo(() => hasUnsyncedTimelineMedia({ clips, audioClips, sources }), [clips, audioClips, sources]);
  const selectedClipIndex = React.useMemo(() => clips.findIndex(clip => clip.id === selectedClipId), [clips, selectedClipId]);
  const selectedClip = clips[selectedClipIndex] || null;
  const activeInfo = offsets[Math.max(0, timelineItemIndex(offsets, playhead))];
  const selectedFraming = clipFraming(selectedClip);
  const selectedSpokenCaption = selectedClip ? spokenCaptions.find(caption => caption.clipId === selectedClip.id) : null;
  const captionTime = playhead === duration ? Math.max(0, duration - 0.001) : playhead;
  const cue = previewCaptions[timelineItemIndex(previewCaptions, captionTime)];
  const currentCaption = cue && captionTime < cue.end ? cue : null;

  const seekTo = React.useCallback((next) => {
    setPlayhead(clamp(next, 0, duration || 0));
  }, [duration]);

  React.useLayoutEffect(() => {
    setPlayhead((value) => clamp(value, 0, duration || 0));
  }, [duration]);

  const activeClipId = activeInfo?.clip.id;

  React.useEffect(() => {
    if (activeClipId) setSelectedClipId(activeClipId);
  }, [activeClipId]);

  const patchSource = React.useCallback((id, patch) => {
    setSources(items => items.map(source => source.id === id ? { ...source, ...patch } : source));
  }, []);

  const acceptUpload = React.useCallback((id, asset) => {
    setSources(items => items.map(source => source.id === id ? {
      ...source, assetId: asset.assetId, serverUrl: asset.url, url: source.url || asset.url, hasAudio: asset.hasAudio,
      duration: Number(asset.duration) || source.duration, offline: false, uploadPhase: 'done', uploadProgress: 100, pendingUploadSession: null,
    } : source));
  }, []);

  const checkUpload = async source => {
    const signal = workSignal();
    patchSource(source.id, { uploadPhase: 'checking' });
    try {
      const { asset } = await confirmVideoAsset(source.pendingUploadSession, scopeHeaders);
      if (!signal.aborted) acceptUpload(source.id, asset);
    } catch (error) {
      if (signal.aborted) return;
      const expired = error.status === 404 && error.directUploadCompletionRejected;
      patchSource(source.id, { uploadPhase: expired ? 'failed' : 'unconfirmed',
        pendingUploadSession: expired ? null : source.pendingUploadSession });
      Toast.warning(expired ? '上传回执已过期，可重新选择原文件' : error.userMessage || error.message);
    }
  };

  const askSourceReconnect = React.useCallback((source, options, signal) => new Promise(resolve => {
    if (signal.aborted) { resolve(false); return; }
    const onAbort = () => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    setReconnectPrompt({ id: source.id, name: source.name, options, choose: value => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) return;
      setReconnectPrompt(null);
      resolve(value);
    } });
  }), []);

  const importFiles = React.useCallback(async (files, targetId) => {
    const list = Array.from(files || []).filter(file => getMediaKind({ type: file.type, url: file.name }) === 'video');
    if (!list.length) return Toast.warning('请选择视频文件');
    if (readingFiles.current && !readingFiles.current.aborted) return Toast.info('请先完成当前导入');
    const signal = workSignal();
    readingFiles.current = signal;
    const temporaryUrls = new Set();
    const usable = [];
    const replaced = new Map();
    try {
      const loaded = await mapConcurrent(list, 4, async file => {
        try {
          const source = await readVideoFile(file, signal);
          temporaryUrls.add(source.url);
          return { file, source: { ...source, ...await videoSourceIdentity(file) } };
        } catch (error) {
          if (!signal.aborted) Toast.warning(error.message);
          return null;
        }
      }, signal);
      if (signal.aborted) return;
      for (const entry of loaded.filter(Boolean)) {
        const { source } = entry;
        const candidates = sourcesRef.current.filter(item => canReconnectVideoSource(item) && !replaced.has(item.id) &&
          (targetId ? item.id === targetId : item.name === source.name && (!item.size || item.size === source.size)));
        if (targetId && !candidates.length) {
          Toast.warning('缺失素材已变化，请重新选择');
          continue;
        }
        const timeline = snapshotRef.current();
        const options = candidates.map(item => {
          const videoPositions = timeline.clips.flatMap((clip, i) => clip.sourceId === item.id ? [i + 1] : []);
          const requiredDuration = [...timeline.clips, ...timeline.audioClips].reduce((end, clip) =>
            clip.sourceId === item.id ? Math.max(end, Number(clip.outPoint) || 0) : end, 0);
          const label = [item.name, formatTime(item.duration), videoPositions.length ? `V1 片段 ${videoPositions.join('、')}`
            : `素材 ${sourcesRef.current.indexOf(item) + 1}`, item.fileModifiedAt ? new Date(item.fileModifiedAt).toLocaleString() : ''].filter(Boolean).join(' · ');
          return { id: item.id, label, compatible: source.duration > 0 && source.duration + 0.05 >= requiredDuration };
        });
        const exact = source.fileFingerprint ? candidates.filter(item => item.fileFingerprint === source.fileFingerprint) : [];
        const automatic = exact.length === 1 && options.some(option => option.id === exact[0].id && option.compatible);
        const chosen = automatic ? exact[0].id : candidates.length ? await askSourceReconnect(source, options, signal) : null;
        if (signal.aborted) return;
        if (chosen === false) continue;
        if (chosen) {
          const previous = candidates.find(item => item.id === chosen);
          if (!sourcesRef.current.includes(previous)) {
            Toast.warning('缺失素材已变化，请重新选择');
            continue;
          }
          source.id = previous.id;
          replaced.set(previous.id, previous);
        }
        usable.push(entry);
      }
      if (!usable.length) return;
      pushHistory();
      setSources(previous => {
        const merged = new Map(previous.map(source => [source.id, source]));
        for (const { source } of usable) merged.set(source.id, source);
        return [...merged.values()];
      });
      setClips(previous => {
        const next = previous.slice();
        for (const { source } of usable) {
          if (!next.some(clip => clip.sourceId === source.id) && !replaced.has(source.id)) next.push({ id: uid('clip'), sourceId: source.id,
            inPoint: 0, outPoint: source.duration, speed: 1, transition: next.length ? 'cut' : 'none' });
        }
        return next;
      });
      for (const { source } of usable) temporaryUrls.delete(source.url);
      for (const previous of replaced.values()) if (previous.url?.startsWith('blob:')) URL.revokeObjectURL(previous.url);
    } catch (error) {
      if (!signal.aborted) Toast.warning(error.message || '导入视频失败');
      return;
    } finally {
      temporaryUrls.forEach(url => URL.revokeObjectURL(url));
      if (readingFiles.current === signal) readingFiles.current = null;
    }
    setSelectedSourceId(usable[0].source.id);
    setUploadingCount(count => count + usable.length);
    Toast.success(`已导入 ${usable.length} 个视频素材，正在上传`);
    await mapConcurrent(usable, 2, async ({ file, source }) => {
      if (signal.aborted) return;
      try {
        const { asset } = await uploadVideoAsset(file, source, {
          headers: scopeHeaders,
          onProgress: event => {
            if (!signal.aborted) patchSource(source.id, { uploadPhase: event.phase,
              ...(event.total ? { uploadProgress: Math.round(event.loaded / event.total * 100) } : {}),
              ...(event.sessionId ? { pendingUploadSession: event.sessionId } : {}) });
          },
        });
        if (!signal.aborted) acceptUpload(source.id, asset);
      } catch (error) {
        if (signal.aborted) return;
        patchSource(source.id, error.directUploadCompletionUnknown ? { uploadPhase: 'unconfirmed' } : { uploadPhase: 'failed', pendingUploadSession: null });
        Toast.warning(`${source.name} · ${error.userMessage || error.message || '上传失败'}`);
      } finally { if (!signal.aborted) setUploadingCount(count => Math.max(0, count - 1)); }
    }, signal).catch(error => {
      if (!signal.aborted) Toast.warning(error.message || '上传视频失败');
    });
  }, [workSignal, scopeHeaders, pushHistory, patchSource, acceptUpload, askSourceReconnect]);

  const addSourceToTimeline = React.useCallback((source, requestedIndex, cue) => {
    if (!source || !source.duration) return;
    pushHistory();
    const clip = { id: uid('clip'), sourceId: source.id, assetId: source.assetId, inPoint: cue ? Number(cue.start) : 0, outPoint: cue ? Number(cue.end) : source.duration, speed: 1, volume: 1, transition: 'cut',
      ...(cue ? { transcriptCue: { start: Number(cue.start), end: Number(cue.end), text: cue.text.trim() } } : {}) };
    setClips((previous) => {
      const index = Number.isInteger(requestedIndex) ? clamp(requestedIndex, 0, previous.length) : previous.length;
      const next = previous.slice();
      next.splice(index, 0, clip);
      return normalizeClipTransitions(next);
    });
    setSelectedClipId(clip.id);
  }, [pushHistory]);

  const addBlankClip = React.useCallback(() => {
    pushHistory();
    const selectedIndex = clips.findIndex((clip) => clip.id === selectedClipId);
    const insertIndex = selectedIndex >= 0 ? selectedIndex + 1 : clips.length;
    const start = offsets[insertIndex] ? offsets[insertIndex].start : duration;
    const blank = {
      id: uid('blank'), kind: 'blank', name: '留白',
      inPoint: 0, outPoint: 2, speed: 1, volume: 0,
      transition: insertIndex === 0 ? 'none' : 'cut',
    };
    const next = clips.slice();
    next.splice(insertIndex, 0, blank);
    setClips(normalizeClipTransitions(next));
    setSelectedClipId(blank.id);
    setPlayhead(start);
    setIsPlaying(false);
    Toast.success('已添加 2 秒留白，可在片段属性中修改时长');
  }, [clips, duration, offsets, pushHistory, selectedClipId]);

  const addSelectedSourceAsAudio = React.useCallback(async () => {
    const source = sources.find((item) => item.id === selectedSourceId);
    if (!source) return Toast.warning('请先在媒体区选择一个素材');
    const { assetId, productionPhotoId } = source;
    if (!assetId && !productionPhotoId) {
      return Toast.warning('请先确认素材已上传，再添加音轨');
    }
    const signal = workSignal();
    const pending = { signal };
    setAudioProbe(pending);
    try {
      const hasAudio = await probeVideoAssetAudio({ assetId, productionPhotoId }, { headers: scopeHeaders, signal });
      if (signal.aborted || !sourcesRef.current.some(item => item.id === source.id &&
        item.assetId === assetId && item.productionPhotoId === productionPhotoId)) return;
      if (hasAudio === false) return Toast.warning('这个素材没有音频轨');
      if (hasAudio !== true) return Toast.warning('暂时无法确认此素材的音轨，请稍后重试');
    } catch {
      if (!signal.aborted) Toast.warning('暂时无法确认此素材的音轨，请稍后重试');
      return;
    } finally {
      setAudioProbe(current => current === pending ? null : current);
    }
    pushHistory();
    setAudioClips((previous) => [...previous, {
      id: uid('audio'), sourceId: source.id, assetId: source.assetId,
      inPoint: 0, outPoint: source.duration, timelineStart: 0, volume: 0.35,
    }]);
    Toast.success('已把素材音频加入 A1 音轨');
  }, [sources, selectedSourceId, pushHistory, scopeHeaders, workSignal]);

  const openTrackEditor = (event, kind, clip) => {
    event.stopPropagation();
    setIsPlaying(false);
    const start = kind === 'caption' ? captionRange(clip, duration).start : kind === 'transcript' ? clip.start : clip.timelineStart || 0;
    seekTo(start);
    setTrackEdit({ kind, clip });
  };

  const changeTrackItem = next => {
    const { kind, clip } = trackEdit;
    if (kind === 'transcript') {
      pushHistory();
      setClips(items => items.map(item => item.id === clip.clipId ? {
        ...item, transcriptCue: next ? { ...item.transcriptCue, correctedText: next.text } : undefined,
      } : item));
      setTrackEdit(null);
      return;
    }
    const items = kind === 'caption' ? captions : audioClips;
    if (items.includes(clip)) {
      pushHistory();
      const changed = next ? items.map(item => item === clip ? next : item) : items.filter(item => item !== clip);
      if (kind === 'caption') setCaptions(changed);
      else setAudioClips(changed);
    }
    setTrackEdit(null);
  };

  const addCaptionAtPlayhead = React.useCallback(() => {
    const text = captionDraft.trim();
    if (!text) return Toast.warning('请输入字幕内容');
    if (!duration) return Toast.warning('请先加入视频片段，字幕原文已保留在输入框');
    const atTail = isCaptionAtTail(playhead, duration);
    const tail = atTail ? tailCaptionRange(duration, previewCaptions.at(-1)?.end) : null;
    if (atTail && !tail) return Toast.warning('片尾没有足够的空白时间，请移动播放头。字幕原文已保留在输入框');
    const caption = tail
      ? { at: tail.start, end: tail.end, duration: tail.end - tail.start }
      : { at: playhead, duration: 3.5 };
    pushHistory();
    setCaptions((items) => [...items, { id: uid('caption'), ...caption, text }].sort((a, b) => Number(a.at ?? a.start) - Number(b.at ?? b.start)));
    setCaptionDraft('');
    if (tail) {
      setIsPlaying(false);
      seekTo(tail.start);
      Toast.info('字幕已放在片尾最后一段空白内');
    }
  }, [captionDraft, duration, playhead, previewCaptions, pushHistory, seekTo]);

  const updateSelectedClip = React.useCallback((patch) => {
    if (!selectedClipId) return;
    pushHistory();
    setClips((previous) => previous.map((clip) => {
      if (clip.id !== selectedClipId) return clip;
      const source = sources.find((item) => item.id === clip.sourceId);
      const next = { ...clip, ...patch };
      if (isBlankClip(next)) {
        next.inPoint = 0;
        next.outPoint = Math.max(0.1, Number(next.outPoint) || 0.1);
        next.speed = 1;
        next.volume = 0;
        return next;
      }
      next.inPoint = clamp(next.inPoint, 0, Math.max(0, (source && source.duration) || next.outPoint));
      next.outPoint = clamp(next.outPoint, next.inPoint + 0.1, (source && source.duration) || next.outPoint);
      next.speed = clamp(next.speed, 0.25, 4);
      return next;
    }));
  }, [selectedClipId, sources, pushHistory]);

  const updateSelectedFraming = patch => {
    setIsPlaying(false);
    if (activeClipId !== selectedClipId) {
      const shot = offsets.find(item => item.clip.id === selectedClipId);
      if (shot) seekTo(shot.start);
    }
    pushHistory();
    setClips(items => items.map(item => item.id === selectedClipId
      ? { ...item, framing: { ...clipFraming(item), ...patch } } : item));
  };

  const startClipTrim = React.useCallback((event, item, edge) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();

    const original = { ...item.clip };
    const blank = isBlankClip(original);
    const source = blank ? null : sources.find((entry) => entry.id === original.sourceId);
    const sourceDuration = Number(source && source.duration) > 0
      ? Number(source.duration)
      : Math.max(0.1, Number(original.outPoint) || 0.1);
    const startX = event.clientX;
    const speed = Math.max(0.01, Number(original.speed) || 1);
    const pointerId = event.pointerId;
    const handle = event.currentTarget;

    pushHistory();
    setIsPlaying(false);
    setSelectedClipId(original.id);
    setPlayhead(item.start);
    setTrimmingClipId(original.id);
    if (handle.setPointerCapture) {
      try { handle.setPointerCapture(pointerId); } catch (_) { /* pointer capture is optional */ }
    }

    const move = (moveEvent) => {
      const timelineDelta = (moveEvent.clientX - startX) / Math.max(1, zoom);
      setClips((previous) => previous.map((clip) => {
        if (clip.id !== original.id) return clip;
        if (blank) {
          const originalDuration = clipDuration(original);
          const nextDuration = edge === 'right'
            ? Math.max(0.1, originalDuration + timelineDelta)
            : Math.max(0.1, originalDuration - timelineDelta);
          return { ...clip, inPoint: 0, outPoint: nextDuration, speed: 1, volume: 0 };
        }
        if (edge === 'right') {
          return {
            ...clip,
            outPoint: clamp(Number(original.outPoint) + (timelineDelta * speed), Number(original.inPoint) + 0.1, sourceDuration),
          };
        }
        return {
          ...clip,
          inPoint: clamp(Number(original.inPoint) + (timelineDelta * speed), 0, Number(original.outPoint) - 0.1),
        };
      }));
    };

    const finish = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      setTrimmingClipId(null);
      if (handle.releasePointerCapture && handle.hasPointerCapture && handle.hasPointerCapture(pointerId)) {
        try { handle.releasePointerCapture(pointerId); } catch (_) { /* pointer may already be released */ }
      }
    };

    window.addEventListener('pointermove', move, { passive: true });
    window.addEventListener('pointerup', finish, { once: true });
    window.addEventListener('pointercancel', finish, { once: true });
  }, [pushHistory, sources, zoom]);

  const deleteClip = React.useCallback((clipId) => {
    if (!clipId) return;
    const index = clips.findIndex((clip) => clip.id === clipId);
    if (index < 0) return;
    pushHistory();
    const next = normalizeClipTransitions(clips.filter((clip) => clip.id !== clipId));
    setClips(next);
    setSelectedClipId((current) => current === clipId
      ? (next[Math.min(index, next.length - 1)] ? next[Math.min(index, next.length - 1)].id : null)
      : current);
    setPlayhead((value) => clamp(value, 0, timelineDuration(next)));
  }, [clips, pushHistory]);

  const deleteSelectedClip = React.useCallback(() => {
    deleteClip(selectedClipId);
  }, [deleteClip, selectedClipId]);

  const duplicateSelectedClip = React.useCallback(() => {
    const index = clips.findIndex((clip) => clip.id === selectedClipId);
    if (index < 0) return;
    pushHistory();
    const copy = { ...clips[index], id: uid('clip'), transition: 'cut' };
    const next = clips.slice();
    next.splice(index + 1, 0, copy);
    setClips(next);
    setSelectedClipId(copy.id);
  }, [clips, selectedClipId, pushHistory]);

  const splitAtPlayhead = React.useCallback(() => {
    const info = offsets.find((item) => item.clip.id === selectedClipId);
    if (!info || playhead <= info.start + 0.08 || playhead >= info.end - 0.08) return Toast.warning('请把播放头移动到所选片段内部');
    pushHistory();
    const sourceTime = info.clip.inPoint + ((playhead - info.start) * (info.clip.speed || 1));
    const left = { ...info.clip, outPoint: sourceTime };
    const right = { ...info.clip, id: uid('clip'), inPoint: sourceTime, transition: 'cut' };
    const index = clips.findIndex((clip) => clip.id === info.clip.id);
    const next = clips.slice();
    next.splice(index, 1, left, right);
    setClips(next);
    setSelectedClipId(right.id);
  }, [clips, offsets, playhead, selectedClipId, pushHistory]);

  const reorderClipAt = React.useCallback((clipId, requestedIndex, follow = false) => {
    const from = clips.findIndex((clip) => clip.id === clipId);
    if (from < 0) return;
    let to = clamp(requestedIndex, 0, clips.length);
    if (from < to) to -= 1;
    if (from === to) return;
    pushHistory();
    const next = clips.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    const ordered = normalizeClipTransitions(next);
    setClips(ordered);
    setSelectedClipId(clipId);
    if (follow) {
      setIsPlaying(false);
      setPlayhead(buildOffsets(ordered)[to].start);
    }
  }, [clips, pushHistory]);

  const getTimelineDropIndex = React.useCallback((event) => {
    const track = event.currentTarget;
    const clipElements = Array.from(track.querySelectorAll('.ve-clip'));
    const pointerX = event.clientX;
    const index = clipElements.findIndex((element) => pointerX < element.getBoundingClientRect().left + (element.getBoundingClientRect().width / 2));
    return index < 0 ? clipElements.length : index;
  }, []);

  const handleTimelineDragOver = React.useCallback((event) => {
    const transferTypes = Array.from(event.dataTransfer.types || []);
    const hasSource = draggedSourceId || transferTypes.includes('application/x-mamage-video-source');
    const hasClip = draggedClipId || transferTypes.includes('application/x-mamage-video-clip');
    if (!hasClip && !hasSource) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = hasSource ? 'copy' : 'move';
    setTimelineDropIndex(getTimelineDropIndex(event));
  }, [draggedClipId, draggedSourceId, getTimelineDropIndex]);

  const clearTimelineDrag = React.useCallback(() => {
    setDraggedClipId(null);
    setDraggedSourceId(null);
    setTimelineDropIndex(null);
  }, []);

  const handleTimelineDrop = React.useCallback((event) => {
    event.preventDefault();
    event.stopPropagation();
    const targetIndex = getTimelineDropIndex(event);
    const sourceId = draggedSourceId || event.dataTransfer.getData('application/x-mamage-video-source');
    const clipId = draggedClipId || event.dataTransfer.getData('application/x-mamage-video-clip');
    if (sourceId) {
      const source = sources.find((item) => item.id === sourceId);
      if (source) addSourceToTimeline(source, targetIndex);
    } else if (clipId) {
      reorderClipAt(clipId, targetIndex);
    }
    clearTimelineDrag();
  }, [addSourceToTimeline, clearTimelineDrag, draggedClipId, draggedSourceId, getTimelineDropIndex, reorderClipAt, sources]);

  React.useEffect(() => {
    const handleDeleteKey = (event) => {
      if (!selectedClipId || !['Delete', 'Backspace'].includes(event.key)) return;
      const target = event.target;
      if (target && (target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]'))) return;
      event.preventDefault();
      deleteClip(selectedClipId);
    };
    window.addEventListener('keydown', handleDeleteKey);
    return () => window.removeEventListener('keydown', handleDeleteKey);
  }, [deleteClip, selectedClipId]);

  const draft = React.useMemo(() => serializableProject({
    name: projectName, aspectRatio, sources, clips, audioClips, captions, productionProjects: sourceProjects,
    ai: { brief, targetDuration, style: editStyle },
  }), [projectName, aspectRatio, sources, clips, audioClips, captions, sourceProjects, brief, targetDuration, editStyle]);
  const latestDraft = React.useRef(draft);
  latestDraft.current = draft;
  const lastLocalDraft = React.useRef(draft);
  const checkingDelivery = publicationScope === draftKey || Boolean(shownRender?.localCut || pendingRender);
  const cutFingerprint = React.useMemo(() => checkingDelivery ? videoCutFingerprint(draft) : null, [checkingDelivery, draft]);
  const draftFingerprint = React.useMemo(() => projectFingerprint(draft), [draft]);
  const emptyFingerprint = React.useRef(draftFingerprint);
  const pendingInput = React.useRef(false);
  const pendingCaption = Boolean(captionDraft.trim());
  pendingInput.current = Boolean(pendingCaption || uploadingCount || projectImportBusy);
  const version = !conflict && !hasUnrenderableClips && !savePromiseRef.current && projectId && draftFingerprint === lastServerFingerprintRef.current ? cloudVersion.current : null;
  const currentCut = { fingerprint: cutFingerprint, version };
  const currentCutLabel = version ? `当前剪辑 v${version}` : cloudVersion.current
    ? `当前为本机剪辑（最近保存 v${cloudVersion.current}）` : '当前剪辑未保存到服务端';
  const viewedRender = selectedCloudJob ? null : shownRender?.localCut;
  const savedRenderVersion = selectedCloudJob ? selectedCloudJob.projectVersion
    : shownRender?.legacyRestored ? shownRender.options?.projectVersion
    : viewedRender?.version ?? shownRender?.options?.projectVersion;
  const renderedVersion = Number.isSafeInteger(savedRenderVersion) && savedRenderVersion > 0 ? savedRenderVersion : null;
  const renderComparison = selectedCloudJob
    ? !renderedVersion ? '' : version === renderedVersion ? ' · 画面与当前剪辑一致' : version ? ' · 旧版成片' : ' · 需核对当前剪辑'
    : renderedVersion && viewedRender?.version === renderedVersion
      ? (viewedRender.fingerprint === cutFingerprint ? ' · 画面与当前剪辑一致' : ' · 旧版成片') : '';

  const persistDraft = React.useCallback((project, id, synced, conflict = '') => {
    try {
      const isolated = draftSlot.write({ ...project, serverProjectId: id, cloudSynced: synced,
        cloudVersion: cloudVersion.current, conflict, ...(id ? {} : { creationKey: creationKey.current }) });
      setTabOnly(isolated && !synced);
      lastLocalDraft.current = project;
      unstartedPublication.current = null;
      return true;
    } catch { return false; }
  }, [draftSlot]);

  React.useLayoutEffect(() => {
    // Opening a saved project or starting a blank one is not an edit.
    if (skipAutoSaveRef.current) lastLocalDraft.current = draft;
    if (!pendingCaption && !tabOnly && lastLocalDraft.current === draft) return;
    // A receipt can arrive for an older edit while the next autosave is pending.
    const flush = () => !captionAtRisk && (!pendingCaption || draftSlot.preserve()) && (lastLocalDraft.current === draft ||
      (!savePromiseRef.current && ((!conflict && lastServerFingerprintRef.current === draftFingerprint) ||
        projectFingerprint(lastLocalDraft.current) === draftFingerprint)) ||
      persistDraft(draft, projectIdRef.current, false, conflict));
    const nav = getNavigation();
    const unblock = nav.block(next =>
      new URL(next, window.location.origin).pathname === new URL(nav.getSnapshot().url, window.location.origin).pathname ||
      flush() || window.confirm('视频工程有修改尚未保存，离开将丢失这些修改。仍要离开吗？'));
    const beforeUnload = event => {
      if (flush() && !tabOnly) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('pagehide', flush);
    return () => {
      unblock();
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('pagehide', flush);
    };
  }, [draft, draftFingerprint, conflict, persistDraft, captionAtRisk, draftSlot, pendingCaption, tabOnly]);

  const saveProject = React.useCallback(({ silent = false, asCopy = false, forRender = false } = {}) => {
    if (conflict && !asCopy) return Promise.resolve(null);
    if (hasUnsyncedTimelineMedia(latestDraft.current)) {
      const local = persistDraft(latestDraft.current, projectIdRef.current, false, conflict);
      setAutoSaveStatus(local ? 'media-local' : 'unsaved');
      if (!silent) Toast.warning(local
        ? '剪辑进度已留在本机。请先同步时间线素材，再保存云端工程。'
        : '剪辑进度尚未保存，请保留此页并重试。');
      return Promise.resolve(null);
    }
    if (asCopy) {
      generation.current++; savePromiseRef.current = null;
      creationKey.current = null; cloudVersion.current = null; projectIdRef.current = null; lastServerFingerprintRef.current = '';
      renderViewRequest.current++;
      setProjectId(null); setConflict(''); setPublicationScope(null);
      setRenderJob(null); setSelectedRender(null); setLocalRenderEntries([]);
      renderReviews.current.clear();
      persistDraft(latestDraft.current, null, false);
    }
    const epoch = generation.current, project = latestDraft.current;
    const current = () => generation.current === epoch;
    const fingerprint = projectFingerprint(project);
    const save = async () => {
      if (!current()) return null;
      let id = projectIdRef.current;
      if (id && fingerprint === lastServerFingerprintRef.current) {
        if (!silent && !forRender) Toast.info('工程已经是最新状态');
        return { id, version: cloudVersion.current };
      }
      setAutoSaveStatus('saving');
      try {
        const payload = { name: project.name, aspectRatio: project.aspectRatio, project: { ...project, serverProjectId: id } };
        let response;
        if (!id) {
          creationKey.current ||= createClientRequestId();
          persistDraft(latestDraft.current, null, false);
          try { response = await createVideoProject({ ...payload, clientRequestId: creationKey.current }, scopeHeaders); }
          catch (error) {
            if (!current()) return null;
            const original = changedCreationReceipt(error);
            if (!original || !Number.isSafeInteger(original.version) || original.version < 1) throw error;
            id = String(original.id);
            promoteVideoPublicationDraft(userId, workspaceId, creationKey.current, id);
            creationKey.current = null;
            cloudVersion.current = original.version;
            projectIdRef.current = id; setProjectId(id);
            persistDraft(latestDraft.current, id, false);
          }
        }
        if (id) response = await updateVideoProject(id, { ...payload,
          project: { ...payload.project, serverProjectId: id }, expectedVersion: cloudVersion.current }, scopeHeaders);
        if (!current()) return null;
        const receipt = response?.project;
        if (!/^[1-9]\d*$/.test(String(receipt?.id || '')) || id && String(receipt.id) !== String(id)) throw Error('尚未收到工程保存确认');
        const savedId = String(receipt.id);
        if (!id) promoteVideoPublicationDraft(userId, workspaceId, creationKey.current, savedId);
        creationKey.current = null;
        cloudVersion.current = Number(receipt.version) || (id ? cloudVersion.current + 1 : 1);
        projectIdRef.current = savedId; setProjectId(savedId);
        lastServerFingerprintRef.current = fingerprint;
        const synced = latestDraft.current === project || projectFingerprint(latestDraft.current) === fingerprint;
        persistDraft(latestDraft.current, savedId, synced);
        setSavedAt(receipt.updatedAt || project.updatedAt);
        setAutoSaveStatus(synced ? 'saved' : 'pending');
        // Undo can match the previous receipt and cancel the timer while this save is in flight.
        if (!synced) recheckAutoSave();
        // Keep the receipt selectable even when we immediately switch away.
        // This list only displays id and name, so saving needs no follow-up GET.
        const name = receipt.name || project.name;
        setProjects(items => String(items[0]?.id) === savedId && items[0].name === name ? items
          : [{ id: savedId, name }, ...items.filter(item => String(item.id) !== savedId)]);
        if (!silent) {
          if (hasUnsyncedTimelineMedia(latestDraft.current)) Toast.warning('云端已保存上一版。当前时间线仍有素材尚未同步。');
          else Toast.success('剪辑工程已保存到服务端');
        }
        return { id: savedId, version: cloudVersion.current };
      } catch (error) {
        if (!current()) return null;
        const reason = !id && error.status === 410 ? 'missing' : id && (error.status === 409 && error.message === 'VIDEO_PROJECT_CHANGED' ? 'changed'
          : error.status === 404 && error.message === 'VIDEO_PROJECT_NOT_FOUND' ? 'missing' : '');
        const local = persistDraft(latestDraft.current, projectIdRef.current, false, reason || '');
        if (reason) {
          generation.current++; setCloudBusy(false); setConflict(reason);
          setAutoSaveStatus(local ? 'local' : 'unsaved');
          return null;
        }
        setAutoSaveStatus(local ? 'error' : 'unsaved');
        if (!silent) Toast.warning(local ? '服务端保存失败，进度已保存在本机' : '工程尚未保存，请保留此页并重试');
        return null;
      }
    };
    if (!silent && !forRender) setCloudBusy(true);
    const task = (savePromiseRef.current || Promise.resolve()).then(save);
    savePromiseRef.current = task;
    return task.finally(() => {
      if (savePromiseRef.current === task) savePromiseRef.current = null;
      if (current() && !silent && !forRender) setCloudBusy(false);
    });
  }, [persistDraft, scopeHeaders, conflict, userId, workspaceId]);

  React.useEffect(() => {
    if (!autoSaveMountedRef.current) { autoSaveMountedRef.current = true; return; }
    const { status: restored, fromSlot } = skipAutoSaveRef.current;
    skipAutoSaveRef.current = false;
    const fingerprint = draftFingerprint;
    if (restored) lastServerFingerprintRef.current = restored === 'saved' ? fingerprint : '';
    // Undo may match the last receipt while a different version is still in flight.
    const synced = !hasUnrenderableClips && !savePromiseRef.current &&
      Boolean(projectIdRef.current && fingerprint === lastServerFingerprintRef.current);
    // Opening the same local draft in a second tab must not give it a new
    // timestamp and force the first editor out of persistent storage.
    const local = fromSlot || restored === 'idle' || persistDraft(draft, projectIdRef.current, synced, conflict);
    if (hasUnrenderableClips) { setAutoSaveStatus(local ? 'media-local' : 'unsaved'); return; }
    if (conflict) { setAutoSaveStatus(local ? 'local' : 'unsaved'); return; }
    if (synced || restored) {
      setAutoSaveStatus(synced ? 'saved' : restored === 'local' ? (local ? 'local' : 'unsaved') : 'idle');
      return;
    }
    setAutoSaveStatus('pending');
    if (uploadingCount) return;
    const epoch = generation.current;
    const timer = setTimeout(() => {
      if (epoch === generation.current && draft === latestDraft.current) return saveProject({ silent: true });
    }, 1800);
    return () => clearTimeout(timer);
  }, [draft, draftFingerprint, hasUnrenderableClips, uploadingCount, persistDraft, saveProject, conflict, saveCheck]);

  // A workspace has one local draft slot. Don't replace it while autosave is
  // debouncing or when the editor keeps working during a slow project load.
  const switchProject = async ({ id, blank, legacy, discard }) => {
    if (!id && !blank && !legacy) return;
    const inputInProgress = () => pendingInput.current || (readingFiles.current && !readingFiles.current.aborted);
    if (inputInProgress()) {
      Toast.warning(captionDraft.trim() ? '请先添加字幕或清空字幕输入框' : '请等待素材导入完成');
      return;
    }
    const epoch = generation.current, request = ++loadRequest.current, editing = editDialog.current;
    const original = latestDraft.current;
    const signal = workSignal();
    const isCurrent = () => !signal.aborted && generation.current === epoch && loadRequest.current === request;
    const canReplace = () => {
      if (!isCurrent()) return false;
      if (original === latestDraft.current && editDialog.current === editing && !inputInProgress()) return true;
      Toast.info('切换期间有新修改，已保留当前工程');
      return false;
    };
    const startBlank = () => {
      if (!canReplace()) return;
      restoreProject({ clips: [] }, [], false);
      skipAutoSaveRef.current = { status: 'idle' };
      lastServerFingerprintRef.current = '';
      setTabOnly(false);
      try { draftSlot.clear(); } catch { /* Browser storage is optional. */ }
      Toast.success('已新建空白视频工程');
    };
    setCloudBusy(true);
    try {
      if (!discard) {
        const pending = savePromiseRef.current;
        const ready = !pending || await pending;
        if (!canReplace()) return;
        const saved = projectIdRef.current ? lastServerFingerprintRef.current : emptyFingerprint.current;
        const hasLocalCopy = !projectIdRef.current && creationKey.current && !unstartedPublication.current;
        const mustSave = draftFingerprint !== saved || hasLocalCopy;
        const safe = ready && !conflict && (!mustSave || await saveProject({ silent: true }));
        if (!safe) {
          if (!canReplace()) return;
          if (blank) Modal.confirm({
            title: '放弃未同步的剪辑？', content: '当前工程还没有保存到云端。新建会清除本机草稿和未同步的修改。',
            okText: '放弃修改并新建', cancelText: '继续编辑', signal, onOk: startBlank,
          });
          else Toast.warning('当前修改尚未同步，请先保存工程再切换');
          return;
        }
        if (!canReplace()) return;
      }
      if (blank) return startBlank();
      if (legacy) {
        if (legacy.serverProjectId) await getVideoProject(legacy.serverProjectId, scopeHeaders, { signal });
        if (!canReplace()) return;
        restoreProject({ ...legacy, serverProjectId: null, creationKey: null, conflict: '' }, null, false);
        setLegacyAvailable(false);
        return;
      }
      const response = await getVideoProject(id, scopeHeaders, { signal });
      if (!canReplace()) return;
      if (String(response.project?.id) !== String(id)) throw Error('工程与所选项目不一致，请重试');
      const saved = response.project.project || {};
      const restoredProductionProjects = Array.isArray(saved.productionProjects) ? saved.productionProjects : [];
      const restoredSources = await refreshProjectMedia(Array.isArray(saved.sources) ? saved.sources : [],
        restoredProductionProjects, scopeHeaders, signal);
      if (!canReplace()) return;
      restoreProject({ ...saved, serverProjectId: response.project.id, cloudVersion: response.project.version, conflict: '', name: response.project.name || saved.name,
        aspectRatio: response.project.aspectRatio || saved.aspectRatio, updatedAt: response.project.updatedAt }, restoredSources, true);
      Toast.success('已载入云端剪辑工程');
    } catch (error) {
      if (isCurrent()) Toast.error(legacy ? '当前账号和工作空间无法确认旧工程的归属' : error.message || '载入工程失败');
    } finally { if (isCurrent()) setCloudBusy(false); }
  };

  const importLegacy = () => Modal.confirm({
    title: '导入本机旧工程？', content: '旧版工程保存在这台电脑上。请确认这是你的工作，再将副本导入当前工作空间。',
    okText: '确认导入', signal: workSignal(), onOk: () => {
      const { draft } = readDraftSnapshot(LEGACY_PROJECT_KEY);
      if (!Array.isArray(draft?.clips)) return Toast.info('没有可导入的旧工程');
      return switchProject({ legacy: draft });
    },
  });

  // Retain only corrections to adopted lines, indexed within an immutable publication revision.
  const reviewSubtitles = React.useCallback((jobId, cut, items, project = latestDraft.current, fingerprint) => {
    if (!cut || !items.length) return items;
    const cache = renderReviews.current;
    const key = jobId + ':' + cut;
    const saved = cache.get(key) || new Map();
    let evidence;
    const result = items.map(item => {
      const { platform, revision, draft } = item;
      if (draft.reviewedCut?.fingerprint !== cut) return item;
      const refs = Array.isArray(draft.references) ? draft.references.filter(ref =>
        (ref?.kind === 'quote' || ref?.kind === 'caption') && typeof ref.text === 'string') : [];
      if (!refs.length) return { ...item, revisions: new Map() };
      const record = saved.get(platform);
      if (record && record.revision === revision && record.count === refs.length) {
        return { ...item, revisions: new Map(record.changes.map(([index, text]) => [refs[index], text])) };
      }
      fingerprint ??= videoCutFingerprint(project);
      if (fingerprint !== cut) return item;
      evidence ??= publicationEvidenceForProject(project);
      const revisions = revisedQuoteTexts(refs, evidence);
      if (Number.isSafeInteger(revision) && revision > 0) {
        const changes = refs.flatMap((ref, index) => revisions.has(ref) ? [[index, revisions.get(ref)]] : []);
        saved.set(platform, { revision, count: refs.length, changes });
      }
      return { ...item, revisions };
    });
    if (saved.size) {
      cache.set(key, saved);
      if (cache.size > 8) cache.delete(cache.keys().next().value);
    }
    return result;
  }, []);

  const canBurnCaptions = previewCaptions.length > 0;
  const sameRender = pendingRender && pendingRender.expectedVersion === version &&
    pendingRender.fingerprint === cutFingerprint && pendingRender.burnCaptions === (canBurnCaptions && burnCaptions);
  const startRender = React.useCallback(async () => {
    if (renderBusy) return;
    const activeId = readActiveVideoRender(renderKey);
    if (activeId) {
      setRenderJob({ id: activeId, status: 'checking' });
      return;
    }
    if (!clips.length) return Toast.warning('时间线为空，无法导出');
    if (uploadingCount) return Toast.warning('素材仍在上传，请稍候');
    if (hasUnrenderableClips) return Toast.warning('时间线上有素材尚未上传，无法用 FFmpeg 导出');
    if (renderLimit) return Toast.warning(renderLimit);
    const signal = workSignal();
    if (renderSubmission.current === signal) return;
    renderSubmission.current = signal;
    renderViewRequest.current++;
    setSelectedRender(null);
    setCloudBusy(true);
    try {
      const project = latestDraft.current;
      const receipt = await saveProject({ forRender: true });
      if (!receipt || signal.aborted) return;
      const fingerprint = videoCutFingerprint(project);
      const historyKey = videoRenderHistoryKey(userId, workspaceId, receipt.id);
      const storageKey = videoPublicationKey(userId, workspaceId, receipt.id);
      const response = await submitRender(historyKey, receipt.id, {
        expectedVersion: receipt.version, publicationCutFingerprint: fingerprint,
        aspectRatio: project.aspectRatio, preset: 'veryfast', crf: 23,
        burnCaptions: canBurnCaptions && burnCaptions,
      }, scopeHeaders, signal, storageKey, project);
      if (!response || signal.aborted || projectIdRef.current !== receipt.id) return;
      const entry = { id: response.job.id, version: receipt.version, fingerprint };
      const stored = rememberVideoRender(historyKey, entry, localRenderEntries);
      setLocalRenderEntries(stored);
      setRenderJob({ ...response.job, localCut: entry });
      // A retry can have older copy than the local head. Only seed exact, acknowledged revisions.
      const submission = response.job.options?.submission;
      if (response.job.options?.publicationCount && submission?.cut === fingerprint) {
        const { heads } = readVideoPublicationState(storageKey);
        const items = Object.entries(submission.publicationRevisions || {}).flatMap(([platform, revision]) => {
          const checkpoint = publicationCheckpoint(storageKey, platform);
          const head = heads[platform]?.find(item => item.id === checkpoint?.head);
          return head?.draft && checkpoint.revision === revision ? [{ platform, revision, draft: head.draft }] : [];
        });
        reviewSubtitles(entry.id, submission.cut, items, project, fingerprint);
      }
      Toast.success(response.replayed ? '已找回上次提交的导出任务' : 'FFmpeg 导出任务已提交');
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 409 && error.message === 'VIDEO_PROJECT_CHANGED') setConflict('changed');
      else Toast.error(error.message || '提交导出失败');
    }
    finally {
      if (renderSubmission.current === signal) renderSubmission.current = null;
      if (!signal.aborted) setCloudBusy(false);
    }
  }, [submitRender, renderBusy, renderKey, clips, hasUnrenderableClips, renderLimit, uploadingCount, saveProject, scopeHeaders, workSignal,
    userId, workspaceId, localRenderEntries, canBurnCaptions, burnCaptions, reviewSubtitles]);

  const viewSavedRender = async entry => {
    if (entry.id === renderJobId) {
      setSelectedRender(null);
      return;
    }
    if (!legacyRenderHistory) {
      renderFocus.current = entry.id;
      setSelectedRender({ id: entry.id });
      return;
    }
    const signal = workSignal();
    const request = ++renderViewRequest.current;
    const targetProjectId = projectIdRef.current;
    try {
      const { job } = await getVideoRender(entry.id, scopeHeaders);
      if (signal.aborted || request !== renderViewRequest.current || projectIdRef.current !== targetProjectId) return;
      if (String(job.projectId) !== String(targetProjectId) || String(job.id) !== String(entry.id)) {
        return Toast.warning('这次导出不属于当前工程');
      }
      const restored = { ...job, localCut: entry, legacyRestored: true };
      if (isActiveVideoRender(job)) {
        if (renderBusy) return Toast.warning('请先等待当前导出结束');
        rememberActiveVideoRender(renderKey, job);
        setRenderJob(restored);
        setSelectedRender(null);
      } else {
        if (job.outputUrl) renderFocus.current = job.id;
        setSelectedRender(restored);
      }
    } catch (error) {
      if (!signal.aborted && request === renderViewRequest.current) Toast.warning(error.message || '暂时无法打开这次导出');
    }
  };

  const cancelRender = async () => {
    const signal = workSignal();
    try {
      const response = await cancelVideoRender(renderJob.id, scopeHeaders);
      const job = response.job || (await getVideoRender(renderJob.id, scopeHeaders)).job;
      if (!signal.aborted) updateRender(job);
    } catch (error) { if (!signal.aborted) Toast.error(error.message || '取消导出失败'); }
  };

  const analysisCandidates = React.useMemo(() => sources.filter(source =>
    source.assetId && visualAnalysisStatus(source.analysis) !== 'done'), [sources]);
  const analyzeAllSources = React.useCallback(async () => {
    if (!analysisCandidates.length) return;
    const signal = workSignal();
    setAiBusy('analysis');
    const counts = { done: 0, partial: 0, technical: 0, failed: 0 };
    try {
      for (const source of analysisCandidates) {
        patchSource(source.id, { analysisState: 'running', analysisError: '' });
        try {
          const { analysis } = await analyzeVideoAsset(source.assetId, { headers: scopeHeaders, signal });
          if (signal.aborted) return;
          const status = visualAnalysisStatus(analysis);
          if (status === 'unknown') throw new Error('未收到画面识别结果');
          counts[status]++;
          patchSource(source.id, { analysis, analysisState: '', analysisError: '' });
        } catch (error) {
          if (signal.aborted) return;
          counts.failed++;
          patchSource(source.id, { analysisState: 'failed', analysisError: error.message || '素材分析失败' });
        }
      }
      const labels = { done: '画面识别完成', partial: '部分识别', technical: '仅技术分段', failed: '分析失败' };
      const message = Object.entries(counts).filter(([, count]) => count).map(([status, count]) => labels[status] + ' ' + count + ' 个').join('，');
      if (counts.done === analysisCandidates.length) Toast.success(message);
      else Toast.warning(message);
    } finally { if (!signal.aborted) setAiBusy(false); }
  }, [analysisCandidates, scopeHeaders, workSignal, patchSource]);

  // A video-platform shortcut can be opened just to look around. Bind its
  // local copy to a project only when the editor first writes something.
  const ensurePublicationProject = React.useCallback(() => {
    if (!unstartedPublication.current || projectIdRef.current) return true;
    if (unstartedPublication.current !== creationKey.current) return false;
    return persistDraft(latestDraft.current, null, false, conflict);
  }, [conflict, persistDraft]);
  const openPublication = React.useCallback(async () => {
    const epoch = generation.current;
    if (!projectIdRef.current && !creationKey.current) {
      creationKey.current = createClientRequestId();
      unstartedPublication.current = creationKey.current;
    }
    setIsPlaying(false);
    setPublicationScope(draftKey);
    if (PublicationPanel) return;
    try {
      const { default: Panel } = await import(/* webpackChunkName: "video-publication" */ './VideoPublication');
      if (generation.current === epoch) setPublicationPanel(() => Panel);
    } catch {
      if (generation.current !== epoch) return;
      setPublicationScope(null);
      Toast.warning('发布文案暂时无法打开，请重试');
    }
  }, [draftKey, PublicationPanel]);

  const selectPublicationPlatform = React.useCallback(platform => {
    setPublicationPlatform(platform);
    if (publicationIntent) getNavigation().setView('videoPublication', { resume: platform });
  }, [publicationIntent]);
  const closePublication = () => {
    setPublicationScope(null);
    // The outer dialog can be cancelled before the reference picker even mounts.
    if (publicationHandoff?.id) publicationHandoff.dismiss();
    if (publicationIntent) getNavigation().setView('videoPublication', null);
  };

  React.useEffect(() => {
    if (!publicationIntent) return;
    const nav = getNavigation();
    const { kind, entry } = nav.getSnapshot();
    // A shortcut opens once. Only history traversal can replay it, never a reload.
    if (kind === 'initial') {
      nav.setView('videoPublication', null);
      return;
    }
    const platform = typeof publicationIntent === 'string' ? publicationIntent
      : kind === 'pop' ? publicationIntent.resume : null;
    if (!Object.hasOwn(videoPublicationPlatforms, platform)) return;
    // Let project restoration finish before attaching the copy to this entry.
    const frame = requestAnimationFrame(() => {
      if (nav.getSnapshot().entry.key !== entry.key) return;
      selectPublicationPlatform(platform);
      openPublication();
    });
    return () => cancelAnimationFrame(frame);
  }, [publicationIntent, selectPublicationPlatform, openPublication]);

  const exportEditDecisionList = React.useCallback(() => {
    const payload = { ...draft };
    payload.duration = duration;
    payload.clips = offsets.map((item, order) => ({ ...item.clip, order, timelineStart: item.start, timelineEnd: item.end }));
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    downloadBlob(blob, `${projectName || 'video-project'}-edit-list.json`);
  }, [draft, duration, offsets, projectName]);

  const applyCut = React.useCallback(result => {
    pushHistory();
    setClips(result.clips);
    setCaptions(Array.isArray(result.plan.captions) ? result.plan.captions : []);
    setSelectedClipId(result.clips[0].id);
    setPlayhead(0); setIsPlaying(false);
    setAiResult({ ...result, pending: false });
    Toast.success(result.provider === 'model' ? '大模型粗剪已应用到时间线' : '本地智能粗剪已应用到时间线');
  }, [pushHistory]);

  const applyAiRoughCut = React.useCallback(async (available, projectContexts = []) => {
    if (!available.length) return Toast.warning('所选素材没有可读取时长的视频');
    const signal = workSignal();
    const original = latestDraft.current;
    setAiBusy('rough-cut');
    try {
      const { prepareRoughCutSources } = await import(/* webpackChunkName: "video-rough-cut" */ '../../server/lib/editor_shared/roughCutSources.mjs');
      if (signal.aborted) return false;
      const prepared = prepareRoughCutSources(available, brief);
      const response = await requestRoughCut({
        projects: projectContexts.map((project) => ({
          id: projectIdentity(project),
          name: projectLabel(project),
          description: project.description || '',
          eventDate: project.eventDate || project.createdAt || '',
          tags: readPhotoTags(project.tags),
        })),
        sources: prepared.sources,
        brief,
        targetDuration: Number(targetDuration) || 45,
        style: editStyle,
        aspectRatio,
      }, { headers: scopeHeaders, signal });
      if (signal.aborted) return false;
      const plan = response && response.plan;
      if (!plan || !Array.isArray(plan.clips)) throw new Error('粗剪方案格式不正确');
      const assets = new Map(available.map(source => [String(source.id), source.assetId]));
      const nextClips = plan.clips.map((item, index) => ({
        id: uid('clip'),
        sourceId: String(item.sourceId),
        assetId: assets.get(String(item.sourceId)),
        inPoint: Number(item.start) || 0,
        outPoint: Number(item.end) || 0,
        speed: Number(item.speed) || 1,
        transition: item.transition || (index ? 'cut' : 'none'),
        reason: item.reason || '',
      })).filter((clip) => clip.outPoint > clip.inPoint && assets.has(clip.sourceId));
      if (!nextClips.length) throw new Error('模型没有生成可用片段');
      const result = { ...response, plan, clips: nextClips, considered: prepared.sources.length, available: prepared.eligibleCount };
      const latest = latestDraft.current;
      if (latest.clips !== original.clips || latest.captions !== original.captions || latest.audioClips !== original.audioClips) {
        setAiResult({ ...result, pending: true });
        Toast.info('粗剪方案已生成，时间线上有随后编辑的内容');
      } else applyCut(result);
      return true;
    } catch (error) {
      if (!signal.aborted) Toast.error(error.message || '生成粗剪失败');
      return false;
    } finally {
      if (!signal.aborted) setAiBusy(false);
    }
  }, [scopeHeaders, workSignal, brief, targetDuration, editStyle, aspectRatio, applyCut]);

  const runAiRoughCut = React.useCallback(async () => {
    const available = sources.filter((source) => source.duration > 0);
    if (!available.length) return Toast.warning('请先导入视频素材或选择相册');
    return applyAiRoughCut(available, sourceProjects);
  }, [sources, sourceProjects, applyAiRoughCut]);

  const importSelectedProductionProjects = React.useCallback(async (arrangeWithAi, activityAlbum) => {
    if (projectImportBusy || aiBusy) return;
    if (!activityAlbum && !selectedProjects.length) return Toast.warning('请至少选择一个相册');
    const projectSignal = workSignal();
    const signal = activityAlbum?.signal || projectSignal;
    const cancelled = () => {
      if (signal.aborted || projectSignal.aborted) return true;
      activityAlbum?.checkScope?.();
      return false;
    };
    setProjectImportBusy(true);
    try {
      let projects = selectedProjects;
      if (activityAlbum) {
        const { eventId, projectId, sectionId } = activityAlbum;
        const albums = await readVideoActivityAlbums(eventId, signal, activityAlbum.assetId);
        if (cancelled()) return;
        const album = albums.find(item => item.projectId === projectId && item.sectionId === sectionId);
        if (!album) throw new Error('报道的相册或环节关联已变化，请重新取用报道');
        projects = [{ id: album.projectId, name: album.title, activitySectionId: album.sectionId }];
      }
      const results = await readVideoAlbums(projects, scopeHeaders, signal);
      if (cancelled()) return;
      const failures = results.filter(entry => entry.error);
      const albums = results.filter(entry => entry.videos?.some(video => video.url));
      const normalized = albums.flatMap(({ videos }) => videos.filter(video => video.url));
      if (!normalized.length) throw new Error(failures[0]?.error.message || '所选相册中没有可播放的视频');
      const hydrated = await mapConcurrent(normalized, 4, source => hydrateRemoteVideoMetadata(source, signal), signal);
      if (cancelled()) return;
      const merged = new Map(sourcesRef.current.map(source => [source.id, source]));
      for (const source of hydrated) merged.set(source.id, { ...merged.get(source.id), ...source });
      const combinedSources = [...merged.values()];
      const videoProjects = albums.map(entry => entry.project);
      const nextSourceProjects = Array.from(new Map([...sourceProjects, ...videoProjects].map((project) => [projectIdentity(project), project])).values());
      setSources(combinedSources);
      setSourceProjects(nextSourceProjects);
      setSelectedSourceId(hydrated[0].id);
      setProjectPickerOpen(false);
      if (projectName === '未命名视频工程') setProjectName(current => current === '未命名视频工程' ? videoProjects.map(projectLabel).join(' + ') : current);
      const readable = hydrated.filter((source) => source.duration > 0);
      const failedCount = failures.length;
      Toast.success(`已从 ${videoProjects.length} 个相册载入 ${hydrated.length} 个视频${failedCount ? `，${failedCount} 个相册读取失败` : ''}`);
      if (arrangeWithAi) {
        const localSources = combinedSources.filter((source) => source.origin !== 'production' && source.duration > 0);
        await applyAiRoughCut([...localSources, ...readable], videoProjects);
      }
    } catch (error) {
      if (!signal.aborted && !projectSignal.aborted) Toast.error(error.message || '相册视频载入失败');
    } finally {
      if (!projectSignal.aborted) setProjectImportBusy(false);
    }
  }, [selectedProjects, workSignal, sourceProjects, projectName, applyAiRoughCut, scopeHeaders, projectImportBusy, aiBusy]);

  const loadActivityAlbum = (eventId, album, source) => importSelectedProductionProjects(false, { eventId, ...album, ...source });

  const timelineWidth = Math.max(900, (duration * zoom) + 90);
  const playheadLeft = duration > 0 ? playhead * zoom : 0;
  const { width: canvasWidth, height: canvasHeight } = videoCanvas({ aspectRatio });
  const saveStatusText = autoSaveStatus === 'unsaved' ? '工程尚未保存，请保留此页并重试'
    : tabOnly ? '其他页面也在剪辑，当前草稿仅暂存于此标签页'
    : autoSaveStatus === 'local' ? '本机草稿，可保存到服务端' : uploadingCount > 0
    ? `素材上传中，完成后自动保存（${uploadingCount}）`
    : autoSaveStatus === 'media-local' ? '剪辑进度仅保存在本机，时间线素材尚未同步'
    : autoSaveStatus === 'pending'
      ? '有修改，等待自动保存…'
      : autoSaveStatus === 'saving'
        ? '正在自动保存…'
        : autoSaveStatus === 'error'
          ? '服务端保存失败，进度已保存在本机'
          : savedAt
            ? `已自动保存 ${new Date(savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
            : '修改后自动保存';

  return (
    <div className="video-editor">
      <header className="ve-topbar">
        <div className="ve-project-heading">
          <span className="ve-app-mark">M</span>
          <div>
            <input value={projectName} onChange={(event) => setProjectName(event.target.value)} aria-label="工程名称" />
            <span className={`ve-save-status is-${autoSaveStatus}`}>{saveStatusText}</span>
          </div>
        </div>
        <div className="ve-top-actions">
          <div className="ve-delivery-actions">
            <button type="button" onClick={() => saveProject({ asCopy: Boolean(conflict) })} disabled={cloudBusy}>{cloudBusy ? '处理中…' : conflict ? '另存为新工程' : '立即保存'}</button>
            <button type="button" onClick={openPublication}>发布文案</button>
            <button type="button" className="is-export" onClick={startRender} disabled={renderBusy || cloudBusy || Boolean(conflict) || !clips.length || uploadingCount > 0 || hasUnrenderableClips || Boolean(renderLimit)} title={renderBusy ? '当前导出尚未结束' : renderLimit || (hasUnrenderableClips ? '时间线上仍有未同步素材' : '使用本地 FFmpeg 渲染 MP4')}>FFmpeg 导出</button>
          </div>
          <div className="ve-edit-actions">
            {legacyAvailable && !projectId && !clips.length && !sources.length && !captions.length && !audioClips.length && projectName === '未命名视频工程'
              && <button type="button" onClick={importLegacy}>导入本机旧工程</button>}
            <button type="button" onClick={() => switchProject({ blank: true })}>新建工程</button>
            <select className="ve-project-select" value={projectId || ''} onChange={(event) => switchProject({ id: event.target.value })} aria-label="载入云端工程">
              <option value="">当前工程</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
            <button type="button" onClick={undo} disabled={!history.length} title="撤销">↶</button>
            <button type="button" onClick={redo} disabled={!future.length} title="重做">↷</button>
            <button type="button" onClick={exportEditDecisionList}>导出剪辑单</button>
            <label className="ve-burn-captions" title="把字幕直接显示在画面上，仍可选择独立字幕轨">
              <input type="checkbox" checked={canBurnCaptions && burnCaptions} disabled={!canBurnCaptions} onChange={(event) => setBurnCaptions(event.target.checked)} />
              烧录字幕
            </label>
            <button type="button" className="is-primary" onClick={runAiRoughCut} disabled={aiBusy || projectImportBusy || !sources.length}>
              {aiBusy === 'rough-cut' ? 'AI 正在编排…' : 'AI 自动粗剪'}
            </button>
          </div>
        </div>
      </header>

      {(incoming || activityIntent) && <div className="ve-incoming">
        <span>{incoming ? `已带来${incoming.name}《${incoming.title || '未命名稿件'}》` : `已带来活动报道《${activityIntent.name || '活动报道'}》`}</span>
        <button type="button" onClick={openPublication}>选段写视频文案</button>
        <button type="button" onClick={onDismiss}>移除来稿</button>
      </div>}

      {publicationScope === draftKey && (PublicationPanel
        ? <PublicationPanel storageKey={videoPublicationKey(userId, workspaceId, projectId, creationKey.current)}
          initialPlatform={publicationPlatform} onPlatformChange={selectPublicationPlatform} ensureProject={ensurePublicationProject}
          offsets={offsets} sources={sources} spokenCaptions={spokenCaptions} previewCaptions={previewCaptions}
          currentCut={currentCut} currentCutLabel={currentCutLabel} IncomingPublication={IncomingPublication}
          publicationContext={{ userId, workspaceId, projectId, scopeHeaders, incoming, activityIntent,
            onLoadActivityAlbum: loadActivityAlbum, loadingActivityAlbum: projectImportBusy || Boolean(aiBusy) }}
          onClose={closePublication} />
        : <Modal visible title="发布文案" footer={null} onCancel={closePublication}>
          <p role="status">正在打开发布文案…</p>
        </Modal>)}

      {transcriptSource && <VideoTranscriptCut source={transcriptSource} onClose={() => setTranscriptId(null)}
        onInsert={cue => {
          addSourceToTimeline(transcriptSource, undefined, cue);
          setTranscriptId(null); setPlayhead(duration); setIsPlaying(false);
          Toast.success('已加入原话片段和字幕，可在 T1 校对');
        }} />}
      {reconnectPrompt && <VideoSourceReconnect key={reconnectPrompt.id} name={reconnectPrompt.name}
        options={reconnectPrompt.options} onChoose={reconnectPrompt.choose} onClose={() => reconnectPrompt.choose(false)} />}
      {trackEdit && <VideoTrackEditor {...trackEdit} duration={duration} onClose={() => setTrackEdit(null)}
        onApply={changeTrackItem} onRemove={() => changeTrackItem(null)} />}
      {pendingRender && !cloudBusy && <p role="status" className="ve-limit-notice">
        未收到导出回执。{sameRender ? '再次点击导出会核对上次的任务和文案版本。' : '剪辑或导出设置已变化，再次导出将新建任务。'}
      </p>}
      {renderLimit && <p role="status" className="ve-limit-notice">{renderLimit}</p>}
      {conflict && <div className="ve-save-conflict" role="alert">
        <span>{conflict === 'missing' ? '云端工程已删除或不可用。' : '另一位编辑已保存了新版本。'}当前剪辑可以另存为新工程。</span>
        {conflict === 'changed' && <button type="button" disabled={cloudBusy} onClick={() => Modal.confirm({
          title: '重新载入云端版本？', content: '当前剪辑会被云端版本替换。如需保留两份，可先另存为新工程。',
          okText: '重新载入', signal: workSignal(), onOk: () => switchProject({ id: projectIdRef.current, discard: true }),
        })}>查看云端版本</button>}
      </div>}
      <div className="ve-body">
        <aside className="ve-media-panel">
          <div className="ve-panel-head">
            <div><strong>媒体</strong><span>{sources.length} 个素材{uploadingCount ? ` · 上传中 ${uploadingCount}` : ''}</span></div>
            <span className="ve-panel-actions">
              <button type="button" className={projectPickerOpen ? 'is-active' : ''} onClick={() => setProjectPickerOpen((open) => !open)}>＋ 相册</button>
              <button type="button" onClick={() => fileInputRef.current && fileInputRef.current.click()}>＋ 本地</button>
            </span>
            <input ref={fileInputRef} type="file" accept="video/*,.mp4,.mov,.m4v,.webm" multiple hidden onChange={(event) => { importFiles(event.target.files); event.target.value = ''; }} />
            <input ref={reconnectInputRef} type="file" accept="video/*,.mp4,.mov,.m4v,.webm" hidden onChange={event => {
              const target = reconnectTarget.current;
              reconnectTarget.current = null;
              if (target?.signal.aborted === false) void importFiles(event.target.files, target.id);
              event.target.value = '';
            }} />
          </div>
          {projectPickerOpen ? (
            <section className="ve-project-picker">
              <div className="ve-project-picker-title">
                <div><strong>选择相册</strong><small>可从多个相册选取视频</small></div>
                <button type="button" aria-label="刷新相册" onClick={albumPages.refresh} disabled={albumPages.busy}>↻</button>
              </div>
              <input className="ve-project-search" value={projectSearch} onChange={(event) => setProjectSearch(event.target.value)} placeholder="搜索相册名称或标签" />
              <div className="ve-project-options">
                {albumPages.busy ? <p>正在读取相册…</p> : null}
                {albumPages.error && <p className="is-error">{albumPages.error} <button type="button" onClick={albumPages.loadNext}>重试</button></p>}
                {!albumPages.busy && !albumPages.error && !albumPages.items.length ? <p>没有匹配的相册</p> : null}
                {albumPages.items.map((project) => {
                  const id = projectIdentity(project);
                  const checked = selectedProjects.some(item => projectIdentity(item) === id);
                  return (
                    <label key={id} className={checked ? 'is-selected' : ''}>
                      <input type="checkbox" checked={checked} onChange={() => checked ? removeSelectedAlbum(id) : setSelectedProjects(items => [...items, project])} />
                      <span><strong>{projectLabel(project)}</strong><small>{project.eventDate || project.createdAt || '相册'}{project.photoCount != null ? ` · ${project.photoCount} 项素材` : ''}</small></span>
                    </label>
                  );
                })}
                {albumPages.hasMore && !albumPages.error && <button type="button" disabled={albumPages.busy} onClick={albumPages.loadNext}>加载更多相册</button>}
              </div>
              {selectedProjects.length > 0 && <div className="ve-selected-albums" role="group" aria-label="已选相册">
                {selectedProjects.map(project => <button type="button" key={projectIdentity(project)}
                  aria-label={'移除 ' + projectLabel(project)} title={'移除 ' + projectLabel(project)}
                  onClick={() => removeSelectedAlbum(projectIdentity(project))}><span>{projectLabel(project)}</span><b aria-hidden="true">×</b></button>)}
              </div>}
              <div className="ve-project-picker-actions">
                <span>已选 {selectedProjects.length} 个相册</span>
                <button type="button" onClick={() => importSelectedProductionProjects(false)} disabled={projectImportBusy || aiBusy || !selectedProjects.length}>仅载入</button>
                <button type="button" className="is-primary" onClick={() => importSelectedProductionProjects(true)} disabled={projectImportBusy || aiBusy || !selectedProjects.length}>{projectImportBusy ? '载入中…' : '载入并 AI 编排'}</button>
              </div>
            </section>
          ) : null}
          <div className="ve-media-list">
            {!sources.length ? (
              <button className="ve-empty-import" type="button" onClick={() => setProjectPickerOpen(true)}>
                <span className="ve-empty-icon">＋</span>
                <strong>选择相册或导入本地视频</strong>
                <small>支持 MP4、MOV 和 WebM</small>
              </button>
            ) : playbackSources.map((source) => (
              <React.Fragment key={source.id}>
              <button
                data-source-id={source.id}
                className={`ve-media-card${source.offline ? ' is-offline' : ''}${selectedSourceId === source.id ? ' is-selected' : ''}${draggedSourceId === source.id ? ' is-dragging' : ''}`}
                type="button"
                draggable={!source.offline && source.duration > 0}
                onClick={() => setSelectedSourceId(source.id)}
                onDoubleClick={() => addSourceToTimeline(source)}
                onDragStart={(event) => {
                  if (source.offline || !source.duration) return event.preventDefault();
                  event.dataTransfer.effectAllowed = 'copy';
                  event.dataTransfer.setData('application/x-mamage-video-source', source.id);
                  event.dataTransfer.setData('text/plain', `source:${source.id}`);
                  setSelectedSourceId(source.id);
                  setDraggedSourceId(source.id);
                }}
                onDragEnd={clearTimelineDrag}
                title={source.offline || !source.duration ? '素材当前不可用' : '单击选择，双击或拖到 V1 加入时间线'}
              >
                <span className="ve-media-thumb">
                  {source.thumbUrl ? <img src={source.thumbUrl} alt="" loading="lazy" /> : source.url ? <video src={source.url} muted preload={source.origin === 'production' ? 'none' : 'metadata'} /> : <span>VIDEO</span>}
                  <i>{formatTime(source.duration)}</i>
                </span>
                <span className="ve-media-meta">
                  <strong>{source.name}</strong>
                  {source.origin === 'production' ? <em>相册 · {source.productionProjectName}</em> : <em>本地上传</em>}
                  <small>{source.processingStatus === 'transcoding' ? '视频转码中' : source.uploadPhase === 'failed' ? '上传失败 · 从「＋ 本地」重新选择原文件'
                    : source.offline ? '素材离线' : aiBusy === 'analysis' && source.analysisState === 'running' ? '正在理解全片时间线…' : source.analysisState === 'failed' ? (source.analysisError || '全程分析失败') : source.analysis ? videoAnalysisLabel(source.analysis) : '双击添加'}</small>
                </span>
              </button>
              {getVideoTranscript(source.analysis)?.segments?.length > 0 && <button type="button" className="ve-transcript-open"
                aria-label={'从「' + source.name + '」按原话选段'} onClick={() => { setTranscriptId(source.id); setIsPlaying(false); }}>按原话选段</button>}
              {canReconnectVideoSource(source) && <button type="button" className="ve-check-upload ve-reconnect-source"
                aria-label={`重连缺失素材 ${source.name}`} onClick={() => {
                  reconnectTarget.current = { id: source.id, signal: workSignal() };
                  reconnectInputRef.current?.click();
                }}>重连缺失素材</button>}
              {['unconfirmed', 'checking'].includes(source.uploadPhase) && source.pendingUploadSession &&
                <button type="button" className="ve-check-upload" aria-label={'核对上传 ' + source.name}
                  disabled={source.uploadPhase === 'checking'} onClick={() => checkUpload(source)}>
                  {source.uploadPhase === 'checking' ? '正在核对上传…' : '核对上传'}</button>}
              </React.Fragment>
            ))}
          </div>
        </aside>

        <main className="ve-stage-column">
          <section className="ve-preview-shell">
            <VideoPreview ref={previewRef} offsets={offsets} sources={playbackSources} audioClips={audioClips} caption={currentCaption}
              playhead={playhead} playing={isPlaying} duration={duration} width={canvasWidth} height={canvasHeight}
              onTime={setPlayhead} onStop={setIsPlaying} />
            <div className="ve-transport">
              <button type="button" onClick={() => seekTo(0)} aria-label="回到开头">|◀</button>
              <button type="button" className="is-play" aria-label={isPlaying ? '暂停' : '播放'} onClick={() => {
                if (!isPlaying) {
                  previewRef.current?.activateAudio();
                  if (playhead >= duration) seekTo(0);
                }
                setIsPlaying(value => !value);
              }} disabled={!clips.length}>{isPlaying ? '❚❚' : '▶'}</button>
              <button type="button" onClick={() => seekTo(duration)} aria-label="到结尾">▶|</button>
              <span className="ve-timecode">{formatTime(playhead, true)} <i>/</i> {formatTime(duration, true)}</span>
              <div className="ve-aspect-switch">
                {['16:9', '9:16', '1:1'].map((ratio) => <button key={ratio} className={aspectRatio === ratio ? 'is-active' : ''} type="button" onClick={() => setAspectRatio(ratio)}>{ratio}</button>)}
              </div>
            </div>
          </section>

          <section className="ve-timeline-shell">
            <div className="ve-timeline-toolbar">
              <div>
                <button type="button" onClick={splitAtPlayhead} disabled={!selectedClip}>✂ 分割</button>
                <button type="button" onClick={duplicateSelectedClip} disabled={!selectedClip}>▣ 复制</button>
                <button type="button" onClick={deleteSelectedClip} disabled={!selectedClip} className="is-danger">⌫ 删除</button>
                <button type="button" onClick={addBlankClip}>＋ 留白</button>
                <button type="button" onClick={addSelectedSourceAsAudio} disabled={!selectedSourceId || (audioProbe && !audioProbe.signal.aborted)}>
                  {audioProbe && !audioProbe.signal.aborted ? '正在核对音轨…' : '＋ 音频轨'}
                </button>
              </div>
              <label>时间线缩放 <input type="range" min="5" max="48" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} /></label>
            </div>
            {clips.length > 1 && <div className="ve-timeline-reorder" role="group" aria-label="调整片段顺序">
              <span aria-live="polite">{selectedClip ? `片段 ${selectedClipIndex + 1} / ${clips.length}` : '选择片段后排序'}</span>
              <button type="button" disabled={selectedClipIndex <= 0}
                onClick={() => reorderClipAt(selectedClipId, selectedClipIndex - 1, true)}>前移片段</button>
              <button type="button" disabled={!selectedClip || selectedClipIndex === clips.length - 1}
                onClick={() => reorderClipAt(selectedClipId, selectedClipIndex + 2, true)}>后移片段</button>
            </div>}
            <div className="ve-timeline-scroll">
              <div className="ve-timeline" style={{ width: timelineWidth }} onClick={(event) => {
                if (event.target.closest('.ve-clip')) return;
                const videoTrack = event.currentTarget.querySelector('.ve-video-track');
                const trackRect = videoTrack ? videoTrack.getBoundingClientRect() : event.currentTarget.getBoundingClientRect();
                seekTo((event.clientX - trackRect.left) / zoom);
              }}>
                <div className="ve-ruler">
                  {Array.from({ length: Math.max(2, Math.ceil(duration / 5) + 1) }, (_, index) => (
                    <span key={index} style={{ left: index * 5 * zoom }}>{formatTime(index * 5)}</span>
                  ))}
                </div>
                <div className="ve-track-label">V1 <small>主视频</small></div>
                <div
                  className={`ve-video-track${timelineDropIndex !== null ? ' is-drag-over' : ''}`}
                  role="group"
                  aria-label="V1 主视频轨道"
                  onDragOver={handleTimelineDragOver}
                  onDrop={handleTimelineDrop}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) setTimelineDropIndex(null);
                  }}
                >
                  {!offsets.length ? <span className="ve-track-drop-hint">将左侧素材拖到这里</span> : null}
                  {timelineDropIndex !== null ? (
                    <span
                      className="ve-drop-marker"
                      style={{ left: ((timelineDropIndex >= offsets.length ? duration : (offsets[timelineDropIndex] || {}).start) || 0) * zoom }}
                    />
                  ) : null}
                  {offsets.map((item, index) => {
                    const source = sources.find((entry) => entry.id === item.clip.sourceId);
                    const blank = isBlankClip(item.clip);
                    const clipName = blank ? '留白' : (source ? source.name : '缺失素材');
                    return (
                      <div
                        key={item.clip.id}
                        role="button"
                        tabIndex={0}
                        aria-label={`${clipName}，${formatTime(item.clip.inPoint)} 到 ${formatTime(item.clip.outPoint)}`}
                        data-clip-id={item.clip.id}
                        draggable={trimmingClipId !== item.clip.id}
                        className={`ve-clip${blank ? ' is-blank' : ''}${activeInfo && activeInfo.clip.id === item.clip.id ? ' is-active' : ''}${selectedClipId === item.clip.id ? ' is-selected' : ''}${draggedClipId === item.clip.id ? ' is-dragging' : ''}${trimmingClipId === item.clip.id ? ' is-trimming' : ''}`}
                        style={{ width: item.duration * zoom, marginLeft: index ? -(item.overlap || 0) * zoom : 0 }}
                        onClick={(event) => {
                          event.stopPropagation();
                          const rect = event.currentTarget.getBoundingClientRect();
                          const localTime = clamp((event.clientX - rect.left) / zoom, 0, item.duration);
                          setSelectedClipId(item.clip.id);
                          seekTo(item.start + localTime);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setSelectedClipId(item.clip.id);
                            seekTo(item.start);
                          }
                        }}
                        onDragStart={(event) => {
                          event.dataTransfer.effectAllowed = 'move';
                          event.dataTransfer.setData('application/x-mamage-video-clip', item.clip.id);
                          event.dataTransfer.setData('text/plain', `clip:${item.clip.id}`);
                          setSelectedClipId(item.clip.id);
                          setDraggedClipId(item.clip.id);
                        }}
                        onDragEnd={clearTimelineDrag}
                      >
                        <span
                          className="ve-clip-trim-handle is-left"
                          role="separator"
                          aria-label={`调整 ${clipName} 左边缘`}
                          title="拖拽调整入点"
                          onPointerDown={(event) => startClipTrim(event, item, 'left')}
                          onClick={(event) => { event.preventDefault(); event.stopPropagation(); }}
                        />
                        <span className="ve-clip-strip" />
                        <button type="button" className="ve-clip-delete" aria-label={`删除片段 ${clipName}`} title="删除片段" onClick={(event) => { event.stopPropagation(); deleteClip(item.clip.id); }}>×</button>
                        <strong>{clipName}</strong>
                        <small>{blank ? `黑场 · ${item.duration.toFixed(1)} 秒` : `${formatTime(item.clip.inPoint)} → ${formatTime(item.clip.outPoint)} · ${item.clip.speed || 1}×`}</small>
                        {item.clip.transition && item.clip.transition !== 'none' ? <i>{item.clip.transition}</i> : null}
                        <span
                          className="ve-clip-trim-handle is-right"
                          role="separator"
                          aria-label={`调整 ${clipName} 右边缘`}
                          title={blank ? '拖拽调整留白时长（无上限）' : '拖拽调整出点（不超过素材时长）'}
                          onPointerDown={(event) => startClipTrim(event, item, 'right')}
                          onClick={(event) => { event.preventDefault(); event.stopPropagation(); }}
                        />
                      </div>
                    );
                  })}
                </div>
                <div className="ve-track-label is-audio">A1 <small>背景音频</small></div>
                <div className="ve-audio-track">
                  {audioClips.map((audio, index) => {
                    const source = sources.find((entry) => entry.id === audio.sourceId);
                    const audioDuration = Math.max(0.1, Number(audio.outPoint) - Number(audio.inPoint));
                    return <button key={audio.id || index} type="button" style={{ left: Number(audio.timelineStart || 0) * zoom, width: Math.max(1, audioDuration * zoom) }} onClick={event => openTrackEditor(event, 'audio', audio)} title={'编辑背景音频「' + (source?.name || '音频') + '」'}>♫ {source ? source.name : '音频'} · {Math.round((audio.volume ?? 0.35) * 100)}%</button>;
                  })}
                </div>
                <div className="ve-track-label is-caption">T1 <small>字幕</small></div>
                <div className="ve-caption-track">
                  {captions.map((caption, index) => {
                    const { start, end } = captionRange(caption, duration);
                    return <button type="button" key={caption.id || index} style={{ left: start * zoom, width: Math.max(1, (end - start) * zoom) }} onClick={event => openTrackEditor(event, 'caption', caption)} title={'编辑字幕「' + caption.text + '」'}>{caption.text}</button>;
                  })}
                  {spokenCaptions.map(caption => <button type="button" className="is-transcript" key={`transcript-${caption.clipId}`}
                    style={{ left: caption.start * zoom, width: Math.max(1, (caption.end - caption.start) * zoom) }}
                    onClick={event => openTrackEditor(event, 'transcript', caption)} title={`校对原话字幕「${caption.text}」`}>{caption.text}</button>)}
                </div>
                <div className="ve-playhead" style={{ left: playheadLeft }}><i /></div>
              </div>
            </div>
          </section>
        </main>

        <aside className="ve-inspector">
          <section className="ve-ai-card">
            <div className="ve-ai-title"><span>✦</span><div><strong>AI 导演</strong><small>自动编排与粗剪</small></div></div>
            {sourceProjects.length ? <div className="ve-ai-project-context"><span>素材相册</span><strong>{sourceProjects.map(projectLabel).join('、')}</strong><small>AI 编排会使用相册名称、时间和标签</small></div> : null}
            <button type="button" className="ve-analysis-run" onClick={analyzeAllSources} disabled={aiBusy || projectImportBusy || !analysisCandidates.length}>{aiBusy === 'analysis' ? '正在分析素材…' : analysisCandidates.length ? `分析 ${analysisCandidates.length} 个素材` : '分析视频素材'}</button>
            <div className="ve-caption-entry">
              <input value={captionDraft} onChange={event => {
                captionPosition.current = playhead;
                setCaptionDraft(event.target.value);
              }} placeholder={`在 ${formatTime(playhead)} 添加字幕`} />
              <button type="button" onClick={addCaptionAtPlayhead}>＋ 字幕</button>
            </div>
            {captionAtRisk && <span role="alert">这行字幕尚未暂存，请添加到时间线后再离开。</span>}
            <label>剪辑目标<textarea rows="5" value={brief} onChange={(event) => setBrief(event.target.value)} /></label>
            <div className="ve-field-row">
              <label>目标时长<input type="number" min="5" max="600" value={targetDuration} onChange={(event) => setTargetDuration(event.target.value)} /><span>秒</span></label>
            </div>
            <div className="ve-style-grid">
              {STYLE_OPTIONS.map((option) => <button key={option.key} type="button" className={editStyle === option.key ? 'is-active' : ''} onClick={() => setEditStyle(option.key)}>{option.label}</button>)}
            </div>
            <button type="button" className="ve-ai-run" onClick={runAiRoughCut} disabled={aiBusy || projectImportBusy || !sources.length}>{aiBusy === 'rough-cut' ? '正在编排…' : '生成并应用粗剪'}</button>
            {aiResult ? (
              <div className="ve-ai-result">
                <strong>{aiResult.plan.title}</strong>
                <p>参与编排的素材 {aiResult.considered}/{aiResult.available} 段，采用了 {new Set(aiResult.clips.map(clip => clip.sourceId)).size} 段。</p>
                {aiResult.plan.summary && <p>{aiResult.plan.summary}</p>}
                {aiResult.pending && <>
                  <p>应用后将替换当前视频片段和字幕，可撤销。</p>
                  <div className="ve-proposal-actions"><button type="button" onClick={() => applyCut(aiResult)}>应用这份粗剪</button>
                    <button type="button" onClick={() => setAiResult(null)}>保留当前剪辑</button></div>
                </>}
                <span>{aiResult.provider === 'model' ? `模型：${aiResult.model}` : '本地智能兜底'} · {aiResult.plan.clips.length} 个片段</span>
              </div>
            ) : null}
          </section>

          <section className="ve-properties">
            <div className="ve-properties-head"><strong>片段属性</strong><span>{selectedClip ? `#${clips.findIndex((clip) => clip.id === selectedClip.id) + 1}` : '未选择'}</span></div>
            {selectedClip ? (
              isBlankClip(selectedClip) ? (
                <>
                  <label>留白时长 <input type="number" min="0.1" step="0.1" value={clipDuration(selectedClip).toFixed(1)} onChange={(event) => updateSelectedClip({ inPoint: 0, outPoint: Math.max(0.1, Number(event.target.value) || 0.1), speed: 1, volume: 0 })} /></label>
                  <label>转场 <select value={selectedClip.transition || 'cut'} onChange={(event) => updateSelectedClip({ transition: event.target.value })}><option value="none">无</option><option value="cut">硬切</option><option value="dissolve">叠化</option><option value="fade">淡入淡出</option><option value="flash">闪白</option></select></label>
                  <div className="ve-trim-range"><span>画面内容</span><strong>纯黑</strong></div>
                  <div className="ve-ai-reason"><span>留白片段</span>播放和导出时保持纯黑画面、静音，可拖拽调整位置。</div>
                </>
              ) : (
                <>
                  <label>入点 <input type="number" min="0" step="0.1" value={Number(selectedClip.inPoint).toFixed(1)} onChange={(event) => updateSelectedClip({ inPoint: Number(event.target.value) })} /></label>
                  <label>出点 <input type="number" min="0.1" step="0.1" value={Number(selectedClip.outPoint).toFixed(1)} onChange={(event) => updateSelectedClip({ outPoint: Number(event.target.value) })} /></label>
                  <label>速度 <select value={selectedClip.speed || 1} onChange={(event) => updateSelectedClip({ speed: Number(event.target.value) })}><option value="0.5">0.5×</option><option value="0.75">0.75×</option><option value="1">1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option></select></label>
                  <label>画面构图 <select value={selectedFraming.fit} onChange={event => updateSelectedFraming({ fit: event.target.value })}>
                    <option value="contain">保留完整画面</option>
                    <option value="cover">填满画布</option>
                  </select></label>
                  <label>主体水平位置 · {Math.round(selectedFraming.x * 100)}%
                    <input aria-label="主体水平位置" type="range" min="0" max="100" value={Math.round(selectedFraming.x * 100)}
                      onChange={event => updateSelectedFraming({ x: Number(event.target.value) / 100 })} />
                  </label>
                  <label>主体垂直位置 · {Math.round(selectedFraming.y * 100)}%
                    <input aria-label="主体垂直位置" type="range" min="0" max="100" value={Math.round(selectedFraming.y * 100)}
                      onChange={event => updateSelectedFraming({ y: Number(event.target.value) / 100 })} />
                  </label>
                  {selectedSpokenCaption && <button type="button" className="ve-transcript-open"
                    onClick={event => openTrackEditor(event, 'transcript', selectedSpokenCaption)}>校对原话字幕</button>}
                  <label>原声音量 <input type="range" min="0" max="2" step="0.05" value={selectedClip.volume === undefined ? 1 : selectedClip.volume} onChange={(event) => updateSelectedClip({ volume: Number(event.target.value) })} /></label>
                  <label>转场 <select value={selectedClip.transition || 'cut'} onChange={(event) => updateSelectedClip({ transition: event.target.value })}><option value="none">无</option><option value="cut">硬切</option><option value="dissolve">叠化</option><option value="fade">淡入淡出</option><option value="flash">闪白</option></select></label>
                  <div className="ve-trim-range"><span>片段长度</span><strong>{clipDuration(selectedClip).toFixed(1)} 秒</strong></div>
                  {selectedClip.reason ? <div className="ve-ai-reason"><span>AI 选用理由</span>{selectedClip.reason}</div> : null}
                </>
              )
            ) : <div className="ve-properties-empty">在时间线上选择一个片段，可调整入点、出点、速度和转场。</div>}
          </section>

          {(checkingRender || shownRender || renderHistory.length > 0 || cloudRenders.nextBeforeId || cloudRenders.error) && <section className="ve-render-card">
            <div><strong>导出任务</strong><span>{currentCutLabel}</span></div>
            {checkingRender && !cloudRenders.accessDenied && <span role="status">正在核对上次的导出任务…</span>}
            {previewRender && renderJob && !checkingRender && <>
              <small role="status">当前导出 {renderJob.progress || 0}% · {renderJob.stage || renderJob.status}</small>
              <button type="button" onClick={() => {
                renderViewRequest.current++;
                if (renderJob.outputUrl) renderFocus.current = renderJob.id;
                setSelectedRender(null);
              }}>返回当前导出</button>
            </>}
            {isActiveVideoRender(renderJob) && !cloudRenders.accessDenied && <button type="button" onClick={cancelRender}>取消导出</button>}
            {shownRender && <>
              <span role="status">{renderedVersion ? '导出自剪辑 v' + renderedVersion : '导出版本未知'}{renderComparison}</span>
              <progress max="100" value={shownRender.progress || 0} />
              <small>{shownRender.progress || 0}% · {shownRender.stage || shownRender.status}</small>
              {shownRender.outputUrl && !cloudRenders.accessDenied && <>
                {shownRender.status === 'completed' && <RenderDetails job={shownRender} />}
                <RenderDelivery key={shownRender.id} job={shownRender} focusRequest={renderFocus}
                  reviewSubtitles={reviewSubtitles}
                  headers={scopeHeaders} version={renderedVersion} onDenied={cloudRenders.denyHistory} />
              </>}
              {shownRender.error && <p>{shownRender.error}</p>}
            </>}
            {(cloudRenders.nextBeforeId || renderHistory.some(item => item.id !== shownRender?.id)) && <details>
              <summary>历史导出</summary>
              {renderHistory.filter(item => item.id !== shownRender?.id).map(item => {
                const version = legacyRenderHistory ? item.version : item.projectVersion;
                const label = Number.isSafeInteger(version) && version > 0 ? '查看 v' + version + ' 导出' : '查看版本未知的导出';
                const description = historyId + '-' + item.id;
                return <button key={item.id} type="button" className="ve-history-entry" disabled={cloudBusy}
                  aria-label={label} aria-describedby={description} onClick={() => viewSavedRender(item)}>
                  {label}
                  <RenderDetails job={item} id={description} />
                </button>;
              })}
              {cloudRenders.nextBeforeId && <button type="button" disabled={cloudBusy || cloudRenders.loadingMore} onClick={cloudRenders.continueHistory}>
                {cloudRenders.loadingMore ? '正在加载…' : '加载更多导出'}
              </button>}
            </details>}
            {cloudRenders.error && <p role="status">{cloudRenders.error}</p>}
            {cloudRenders.status === 'error' && <button type="button" disabled={cloudBusy} onClick={cloudRenders.continueHistory}>重试读取历史</button>}
          </section>}
        </aside>
      </div>
    </div>
  );
}

export default function VideoEditor(props) {
  return <ScopedVideoEditor key={JSON.stringify([props.userId, props.workspaceId])} {...props} />;
}
