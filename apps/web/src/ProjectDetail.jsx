import { readErrorBody, serverMessage } from './services/httpError.mjs';
import { getVideoTranscript } from '../../server/lib/editor_shared/videoEvidence.mjs';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { normalizeTimelineSections, getPhotoTimelineSectionId, getPhotoTimelineSectionLabel } from './utils/albumTimeline';
import VideoTranscript from './VideoTranscript';
import VideoTimeline from './VideoTimeline';
import { formatVideoSemanticTime, seekMediaTime, seekToTranscriptEvidence } from './utils/videoTime';
import { downloadBlob } from './utils/downloadBlob.js';
import AlbumTimelineEditor from './AlbumTimelineEditor';
import SimilarPhotoCard from './SimilarPhotoCard';
import StagedMediaPreview from './StagedMediaPreview';
import useUploadStaging, { acceptedUploadFiles, groupStagedFiles, stagedFilesBySection, uploadFileGroups, MOBILE_MEDIA_ACCEPT, DESKTOP_MEDIA_ACCEPT } from './useUploadStaging';
import { getMediaKind as getMediaTypeFromItem, isImageUrl, mediaFileExtension } from './utils/photoMedia';
import { ViewerInfoButton, ViewerOriginalButton } from './ui/ViewerControls';
import { createPhotoFaceRead } from './services/photoFaceRead';
import useAlbumSelection from './useAlbumSelection';
import { AI_QUALITY_TAGS, getAISelectionLabel, getAISelectionColor, formatAiQualityTooltip, getPhotoAiLabel, getPhotoAiQuality, getPhotoAiScore, rankSimilarPhotos } from './utils/photoQuality';
import { appendTagDraft, readAlbumTags, readPhotoTags } from './utils/photoTags';
import TagEditor from './TagEditor';
import { albumEditPayload } from './utils/albumMetadata';
import { eventDateKey } from './utils/projectCalendar';
import { extractFaceNames } from './utils/photoPeople';
// src/ProjectDetail.jsx
import { getUser } from './services/accountService';
import React from 'react';
import useMaxWidth from './useMaxWidth';
import { createPortal } from 'react-dom';
import { FolderInput } from 'lucide-react';
import { Button, Tag, Spin, Empty, Modal, Input, Toast, HexLoader, Typography } from './ui';
import AlbumDetailsFields from './AlbumDetailsFields';
import AlbumFormModal from './AlbumFormModal';
import AlbumActionBar from './AlbumActionBar';
import AlbumPhotoTransferDialog from './AlbumPhotoTransferDialog';
import { prepareAlbumPhotoSelection } from './services/photoAlbumTransferService';
import PhotoDescription, { PhotoFieldLabel } from './PhotoDescription';
import SearchFeedback, { SearchScopeHeading, SearchCriteria, SearchEmpty, SearchFailure, describeSearchFailure, SearchMatchEvidence, SearchSkeleton } from './SearchFeedback';
import {

  IconClose,

  IconInfoEdit,
  IconMasonryView,
  IconSimilarStack,
  IconSparkleAI,
  IconTimelineFlow,
  IconGridView,

  IconPlus,
  IconSearch,
  IconTrash,
  IconDownload,
  IconShare,
  IconSliders,
  IconFaceScan,
  IconStar,
  IconChevronLeft,
  IconChevronRight,
  IconGroupRescue } from
'./ui/icons';
import './ProjectDetail.css';
import './mediaViewer.css';
import { GlassReveal, ViewerDisplaySettings, useViewerAppearance } from './ui/Glass';
import useMediaViewerDialog from './useMediaViewerDialog';
import useNavigation, { useNavigationState } from './useNavigation';
import { navigate, getNavigation, navigatePhotoSearch, openMediaRoute, closeMediaRoute } from './utils/navigation';
import { getProjectById, updateProject, deleteProject } from './services/projectService';
import { canEditMetadata } from './utils/metadataEditPermissions';
import { getToken } from './services/authService';
import { createPhotoStatusPolling } from './services/photoStatusPolling';
import { mergePhotoSearchPage } from './services/photoQueryService';
import { fetchRandomByProject, searchPhotos, getPhotoById, getPhotoPersonObservations, updatePhoto, assignPhotosTimelineSection, getFacePersonInfo, getFaceAvatar, getFacePersonPhotos, labelFacePerson, renameFacePerson, warmUploadApiProbe, deletePhotos, getPhotoFaces, runGroupRescueJob, getPersonFaces, previewPersonSplit, splitPerson } from './services/photoService';
import { resolveAssetUrl, BASE_URL, request } from './services/request';
import { hydrateSimilarityPhotos } from './services/similarityPhotos';
import { findProjectPreviewIndex } from './utils/projectPreviewPhotos';
import { buildPhotoFocusUrl, readPhotoFocusIntent, consumePhotoFocusIntent, focusPhotoCard } from './utils/photoFocus';
import { getDirectMediaUrl, downloadOriginalMedia, clearDirectMediaUrlCache } from './services/directStorage';
import { getBatchVideoDownload } from './services/batchVideoDownload';
import { PHOTO_DRAG_TYPE, hasDragType, isExternalFileDrag, readDraggedPhotos, writeDraggedPhotos } from './utils/photoDrag';
import FindMeModal from './FindMeModal';
import { SplitFaceButton } from './FaceThumbnail';
import FacePersonMerge, { FaceLabelChoice } from './FacePersonMerge';
import UploadProgressSummary, { UploadReviewNotice } from './UploadProgressSummary';
import ExternalImportModal from './ExternalImportModal';
import ExternalImportStatus from './ExternalImportStatus';
import IfCan from './permissions/IfCan';
import PermButton from './permissions/PermButton';
import { canAny, getPermissions } from './permissions/permissionStore';
import {
  DEFAULT_PHOTO_ADJUSTMENTS,
  buildPhotoAdjustments,
  getPhotoAdjustmentStyle,
  getToneAdjustmentKey,
  isDefaultPhotoAdjustments,
  normalizePhotoAdjustments,
  renderPhotoAdjustmentsToCanvas } from
'./utils/photoAdjustments';
import { getFaceBoxStyle } from './utils/faceGeometry';
import { canDeletePhoto, getPhotoDeleteErrorMessage, isPhotoUploadedBy } from './utils/photoDeletePermissions';
import ViewerToneImage, { requestRenderedToneBlob } from './ProjectTonePreview';
import { rotatedSize, cropPixels, straightenedCrop, fitCropAspect } from '../../server/lib/photo_tone/geometry.mjs';
import PhotoToneControls from './PhotoToneControls';
import {
  createInitialUploadProgress,
  getUploadFileKey,
  reduceUploadProgress } from
'./utils/uploadProgress';


const { Text } = Typography;
const ACTIVE_ANALYSIS_STATUSES = new Set(['pending', 'queued', 'running', 'processing']);
const GALLERY_INITIAL_RENDER_LIMIT = 96;
const GALLERY_RENDER_BATCH_SIZE = 96;
const PROJECT_DETAIL_TIMEOUT_MS = 12000;
const GROUP_RESCUE_VISIBLE = false;

function getAISelectionChipClass(label) {
  if (label === 'recommended') return 'viewer-chip--good';
  if (label === 'medium') return 'viewer-chip--medium';
  if (label === 'rejected') return 'viewer-chip--bad';
  return '';
}

function isVideoMeta(meta) {
  return getMediaTypeFromItem(meta) === 'video';
}

function getVideoUploadState(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const raw = String(meta.uploadState || meta.upload_state || meta.processingStatus || meta.processing_status || '').toLowerCase();
  if (raw === 'failed' || raw === 'error') return 'failed';
  if (raw === 'video-processing' || raw === 'transcoding' || raw === 'processing' || raw === 'queued') return 'processing';
  // 无显式状态时不能把"视频且无 playback"判为 processing——
  // 存量视频没有 playback_url 时应回退播放原始文件，否则永久卡在"转码中"。
  return '';
}

function isVideoUploadPlaceholder(meta) {
  return Boolean(meta && meta.uploadPlaceholder && getMediaTypeFromItem(meta) === 'video');
}

function getPhotoThumbCandidate(item) {
  if (!item) return '';
  if (typeof item === 'string') return item;
  if (getMediaTypeFromItem(item) === 'video') return item.thumbSrc || item.thumbUrl || item.posterUrl || item.poster || item.thumbnail || item.url || item.originalSrc || item.originalUrl || item.fullUrl || item.src || item.fileUrl || '';
  return item.thumbSrc || item.thumbUrl || item.thumbnail || item.thumb || item.url || item.imageUrl || item.src || item.fileUrl || item.originalSrc || item.originalUrl || item.original || item.fullUrl || item.full || item.large || '';
}

function getPhotoOriginalCandidate(item) {
  if (!item) return '';
  if (typeof item === 'string') return item;
  return item.originalSrc || item.originalUrl || item.original || item.fullUrl || item.full || item.large || item.url || item.imageUrl || item.src || item.fileUrl || item.thumbSrc || item.thumbUrl || item.thumbnail || item.thumb || '';
}

function getVideoPlaybackCandidate(item) {
  if (!item || typeof item !== 'object') return '';
  return item.playbackSrc || item.playbackUrl || item.playback_url || item.playback || item.webPlaybackUrl || item.web_playback_url || '';
}

function getPhotoRecordId(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.uploadPlaceholder) return null;
  const raw = item.id || item.photoId || item.photo_id || item.imageId || item.image_id || null;
  if (raw === null || raw === undefined) return null;
  const sid = String(raw).trim();
  return sid || null;
}

function HistogramView({ histogram }) {
  const bins = Array.isArray(histogram) && histogram.length ? histogram : Array(256).fill(0);
  const max = Math.max(1, ...bins);
  const points = bins.map((value, idx) => {
    const x = idx / 255 * 100;
    const y = 100 - Math.sqrt(value / max) * 92;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  }).join(' ');
  const areaPoints = `0,100 ${points} 100,100`;
  return (
    <svg className="tone-histogram-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <polygon points={areaPoints} />
      <polyline points={points} />
    </svg>);

}





function extractPhotoSemantic(photo) {
  const allTags = readPhotoTags(photo && photo.tags);
  const aiLabel = getPhotoAiLabel(photo, allTags);
  const tags = allTags.filter((tag) => !AI_QUALITY_TAGS.includes(tag));
  const description = String(photo && (photo.description || photo.desc) || '').trim();
  const aiStatus = normalizePhotoAiStatus(photo && (
  photo.aiStatus ||
  photo.ai_status ||
  photo.analysisStatus ||
  photo.analysis_status ||
  photo.semanticStatus ||
  photo.semantic_status)
  );
  return {
    tags,
    description,
    aiLabel,
    aiStatus,
    analysisPending: ACTIVE_ANALYSIS_STATUSES.has(aiStatus),
    analysisFailed: aiStatus === 'failed',
    hasAnalysis: Boolean(description || tags.length)
  };
}

function normalizePhotoAiStatus(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw === 'queued' || raw === 'pending') return 'pending';
  if (raw === 'processing' || raw === 'running') return 'running';
  if (raw === 'succeeded' || raw === 'success' || raw === 'complete' || raw === 'completed') return 'done';
  if (raw === 'error') return 'failed';
  return raw;
}

function parseVideoAnalysis(value) {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function getVideoSemanticAnalysis(meta) {
  return parseVideoAnalysis(meta && (meta.videoAnalysis || meta.video_analysis || meta.temporalAnalysis || meta.temporal_analysis));
}

function getVideoSemanticGlobal(analysis) {
  return analysis && analysis.global && typeof analysis.global === 'object' ? analysis.global : {};
}

function isVideoTranscriptFinal(analysis) {
  const status = String(getVideoTranscript(analysis)?.status || '').trim().toLowerCase();
  return ['done', 'partial', 'no-speech', 'unavailable', 'disabled', 'failed'].includes(status);
}

function toVideoSemanticList(value, limit = 16) {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  const seen = new Set();
  return values.map((item) => String(item || '').trim()).filter((item) => {
    if (!item || seen.has(item)) return false;
    seen.add(item);
    return true;
  }).slice(0, limit);
}


function normalizePhotoForGallery(photo) {
  if (!photo || typeof photo !== 'object') return null;
  const id = getPhotoRecordId(photo);
  const meta = normalizeProjectImageMeta(photo);
  const src = meta.thumbSrc || meta.originalSrc;
  if (!id || !src) return null;
  return { src, meta: { ...meta, id, photoId: id } };
}


function normalizeProjectImageMeta(item) {
  const meta = typeof item === 'string' ? { url: item } : item;
  return {
    ...meta,
    mediaType: getMediaTypeFromItem(meta),
    thumbSrc: meta?.thumbSrc || resolveAssetUrl(getPhotoThumbCandidate(meta)),
    originalSrc: meta?.originalSrc || resolveAssetUrl(getPhotoOriginalCandidate(meta)),
    playbackSrc: meta?.playbackSrc || resolveAssetUrl(getVideoPlaybackCandidate(meta)) || undefined
  };
}

function toFiniteNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeRelatedFacePhotos(input) {
  if (!Array.isArray(input)) return [];
  return input.map((item, idx) => {
    if (!item) return null;
    if (typeof item === 'string') {
      const url = resolveAssetUrl(item);
      return { id: `photo-${idx + 1}`, url, thumbUrl: url, title: `照片 ${idx + 1}` };
    }
    const id = item.id || item.photoId || item.photo_id || item.imageId || item.image_id || `photo-${idx + 1}`;
    const thumb = item.thumbUrl || item.thumbSrc || item.thumbnail || item.thumb || item.url || item.src || '';
    const full = item.url || item.originalUrl || item.originalSrc || item.src || thumb;
    return {
      id: String(id),
      photoId: String(id),
      projectId: item.projectId || item.project_id || null,
      projectName: item.projectName || item.project_name || '',
      url: full ? resolveAssetUrl(full) : '',
      thumbUrl: thumb ? resolveAssetUrl(thumb) : full ? resolveAssetUrl(full) : '',
      title: item.title || item.description || item.name || `照片 ${idx + 1}`,
      description: item.description || ''
    };
  }).filter(Boolean);
}

function faceReadMessage(error) {
  if (error?.status === 403) return '暂无权限查看这张照片的人脸';
  if (error?.status === 404) return '照片或人脸记录已不可用';
  return '人脸信息读取失败，请重试';
}

function normalizeFaceDetections(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const data = root.data && typeof root.data === 'object' ? root.data : root;
  const list = Array.isArray(root) ?
  root :
  Array.isArray(data.faces) ?
  data.faces :
  Array.isArray(data.list) ?
  data.list :
  Array.isArray(data.items) ?
  data.items :
  Array.isArray(data.results) ?
  data.results :
  Array.isArray(data.boxes) ?
  data.boxes :
  [];

  const defaultImgW = toFiniteNumber(data.imageWidth ?? data.image_width ?? root.imageWidth ?? root.image_width);
  const defaultImgH = toFiniteNumber(data.imageHeight ?? data.image_height ?? root.imageHeight ?? root.image_height);

  return list.map((item, idx) => {
    const face = item && typeof item === 'object' ? item : null;
    if (!face) return null;
    const rect = face.bbox || face.box || face.rect || face.region || face.faceBox || face.location || {};

    let left = toFiniteNumber(rect.left ?? rect.x ?? rect.x1 ?? rect.minX ?? face.left ?? face.x ?? face.x1 ?? face.minX);
    let top = toFiniteNumber(rect.top ?? rect.y ?? rect.y1 ?? rect.minY ?? face.top ?? face.y ?? face.y1 ?? face.minY);
    let width = toFiniteNumber(rect.width ?? rect.w ?? face.width ?? face.w);
    let height = toFiniteNumber(rect.height ?? rect.h ?? face.height ?? face.h);
    const right = toFiniteNumber(rect.right ?? rect.x2 ?? rect.maxX ?? face.right ?? face.x2 ?? face.maxX);
    const bottom = toFiniteNumber(rect.bottom ?? rect.y2 ?? rect.maxY ?? face.bottom ?? face.y2 ?? face.maxY);

    if ((left === null || top === null || width === null || height === null) && Array.isArray(rect) && rect.length >= 4) {
      left = left ?? toFiniteNumber(rect[0]);
      top = top ?? toFiniteNumber(rect[1]);
      width = width ?? toFiniteNumber(rect[2]);
      height = height ?? toFiniteNumber(rect[3]);
    }
    if (width === null && left !== null && right !== null) width = right - left;
    if (height === null && top !== null && bottom !== null) height = bottom - top;
    if (left === null || top === null || width === null || height === null || width <= 0 || height <= 0) return null;

    const normalizedHint = Boolean(face.normalized ?? rect.normalized ?? data.normalized ?? root.normalized);
    const looksNormalized = Math.abs(left) <= 1.05 && Math.abs(top) <= 1.05 && Math.abs(width) <= 1.2 && Math.abs(height) <= 1.2;
    const unit = normalizedHint || looksNormalized ? 'ratio' : 'pixel';
    const faceNo = face.faceNo || face.faceNumber || face.no || idx + 1;
    const faceId = String(face.faceId || face.face_id || face.id || face.trackId || `face-${faceNo}`);
    const rawPhotoId = face.photoId || face.photo_id || face.imageId || face.image_id || '';
    const photoId = rawPhotoId ? String(rawPhotoId) : '';
    const personIdRaw = face.personId || face.person_id || face.identityId || face.identity_id || face.clusterId || face.cluster_id || null;
    const personId = personIdRaw !== null && personIdRaw !== undefined && String(personIdRaw).trim() !== '' ? String(personIdRaw) : '';
    const personNameRaw = face.personName || face.person_name || face.name || (personId && face.label) || '';
    const personName = String(personNameRaw || '').trim();

    return {
      faceId,
      photoId,
      faceNo,
      personId,
      personName,
      label: personName || face.label || (personId ? `人物#${personId}` : `人脸#${faceNo}`),
      left,
      top,
      width,
      height,
      unit,
      imageWidth: toFiniteNumber(face.imageWidth ?? face.image_width ?? rect.imageWidth ?? defaultImgW),
      imageHeight: toFiniteNumber(face.imageHeight ?? face.image_height ?? rect.imageHeight ?? defaultImgH),
      score: toFiniteNumber(face.score ?? face.confidence ?? face.similarity),
      relatedPhotos: normalizeRelatedFacePhotos(face.relatedPhotos || face.photos || face.matches || []),
      raw: face
    };
  }).filter(Boolean);
}

function normalizeFacePerson(payload, sourceFace) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const data = root.data && typeof root.data === 'object' ? root.data : root;
  const profile = [data.person, data.profile].find(value => value && typeof value === 'object');
  const face = data.face && typeof data.face === 'object' ? data.face : (!profile && ('faceId' in data || 'face_id' in data || 'faceNo' in data || 'bbox' in data) ? data : null);
  const person = profile || face || data;
  const explicitId = 'personId' in person || 'person_id' in person;
  const hasIdentity = explicitId || 'id' in person || Boolean(face);
  let identity = sourceFace?.personId;
  if (explicitId) identity = person.personId ?? person.person_id;
  else if (hasIdentity) identity = person === face ? null : person.id;
  const personId = String(identity ?? '');
  const faceId = String(face?.faceId ?? face?.face_id ?? face?.id ?? sourceFace?.faceId ?? '');
  const personName = String(hasIdentity
    ? person.name || person.personName || person.person_name || (personId && person.label) || ''
    : sourceFace?.personName || '').trim();
  const allRelatedPhotos = normalizeRelatedFacePhotos(
    data.relatedPhotos || data.photos || person.relatedPhotos || person.photos || sourceFace?.relatedPhotos || []
  );
  const relatedPhotos = data.page === undefined ? allRelatedPhotos.slice(0, 24) : allRelatedPhotos;

  return {
    personId,
    faceId,
    personName,
    employeeNo: person.employeeNo || '', department: person.department || '', title: person.title || '',
    alias: person.alias || '', importance: Number(person.importance) || 0, note: person.note || '',
    displayName: personName || (personId ? `人物#${personId}` : sourceFace?.faceNo ? `人脸#${sourceFace.faceNo}` : '未标注人物'),
    reviewReason: !personId && (face ? face.reviewReason : sourceFace?.raw?.reviewReason) || '',
    description: String(person.description || person.bio || person.summary || '').trim(),
    // 服务端按人脸裁好的头像（data URI）。有它就直接当主图，不再下原图 + CSS 缩放
    avatarDataUrl: typeof data.avatarDataUrl === 'string' && data.avatarDataUrl ? data.avatarDataUrl : '',
    avatarFaceId: data.avatarFaceId ? String(data.avatarFaceId) : '',
    photoTotal: data.total !== undefined && Number.isFinite(Number(data.total)) ? Number(data.total) : allRelatedPhotos.length,
    photoTotalKnown: data.total !== undefined || Array.isArray(data.relatedPhotos) || Array.isArray(data.photos),
    photoPage: Number(data.page) || 1,
    photoHasMore: data.hasMore === undefined ? allRelatedPhotos.length > relatedPhotos.length : Boolean(data.hasMore),
    relatedPhotos,
    sourceFace: sourceFace || null,
    raw: data
  };
}

function ProjectDetailInner({
  projectId,
  initialProject,
  onBack,
  initialOpenPhotoId,
  initialOpenPhotoSrc,
  onInitialOpenPhotoHandled,
  initialOpenUpload = false,
  onInitialUploadHandled,
  readOnly = false,
  currentUser = null,
  galleryMode: controlledGalleryMode,
  onGalleryModeChange,
  onProjectHeaderChange,
  onFocusHeaderSearch,
  onShareAlbum,
  shareUnitId,
  albumCopyReceipt,
  stationSelectionRef
}) {
  const route = useNavigation();
  const routeParams = new URL(route.url, window.location.origin).searchParams;
  const routePhotoId = routeParams.get('photoId');
  const DISABLE_UPLOAD_FEATURE = !!readOnly;
  const DISABLE_DELETE_FEATURE = !!readOnly;

  const searchKeyword = routeParams.get('q') || '';
  const activeAlbumSearch = React.useRef(Boolean(searchKeyword.trim()));
  React.useLayoutEffect(() => { activeAlbumSearch.current = Boolean(searchKeyword.trim()); }, [searchKeyword]);
  const [project, setProject] = React.useState(initialProject || null);
  const [images, setImages] = React.useState(() => !searchKeyword.trim() && initialProject?.images ? initialProject.images.map((it) => resolveAssetUrl(getPhotoThumbCandidate(it))) : []);
  const [photoMetas, setPhotoMetas] = React.useState(() => !searchKeyword.trim() && initialProject?.images ? initialProject.images.map(normalizeProjectImageMeta) : []);
  const [loading, setLoading] = React.useState(() => !!projectId);
  const [error, setError] = React.useState(null);
  const [focusPhotoId, setFocusPhotoId] = React.useState(null);
  const [highlightedPhotoId, setHighlightedPhotoId] = React.useState(null);
  const photoFocusControllerRef = React.useRef(null);
  React.useEffect(() => () => {
    photoFocusControllerRef.current?.cleanup();
    photoFocusControllerRef.current = null;
  }, [projectId, focusPhotoId]);
  React.useEffect(() => {
    const readFocus = () => {
      const intent = readPhotoFocusIntent(window.location.href);
      setFocusPhotoId(intent?.projectId === String(projectId) ? intent.photoId : null);
    };
    readFocus();
    window.addEventListener('popstate', readFocus);
    return () => window.removeEventListener('popstate', readFocus);
  }, [projectId]);

  // upload / staging
  const [uploadMode, setUploadMode] = React.useState(false);
  const uploadLinkHandled = React.useRef(false);
  const { rows: staged, files: stagingFiles, review, add, remove, clear, assign, previewFailed, applyResults } = useUploadStaging();
  const [selectedUploadSectionId, setSelectedUploadSectionId] = React.useState('');
  const [uploading, setUploading] = React.useState(false);
  const uploadInFlight = React.useRef(false);
  const [uploadProgress, setUploadProgress] = React.useState(null);
  const [externalImportVisible, setExternalImportVisible] = React.useState(false);
  const [externalImportRefreshKey, setExternalImportRefreshKey] = React.useState(0);

  // edit modal
  const [editVisible, setEditVisible] = React.useState(false);
  const [editTitle, setEditTitle] = React.useState('');
  const [editDescription, setEditDescription] = React.useState('');
  const [editEventDate, setEditEventDate] = React.useState('');
  const editOriginal = React.useRef(null);
  const [editTags, setEditTags] = React.useState([]);
  const [editSaving, setEditSaving] = React.useState(false);
  const [userPermissions, setUserPermissions] = React.useState(() => getPermissions());
  const [deletingProject, setDeletingProject] = React.useState(false);

  // timeline sections editor
  const [timelineEditVisible, setTimelineEditVisible] = React.useState(false);
  const [moveSectionVisible, setMoveSectionVisible] = React.useState(false);
  const [assigningSection, setAssigningSection] = React.useState(false);

  // 照片拖拽中：左侧环节导航进入"可移入"状态
  const [photoDragActive, setPhotoDragActive] = React.useState(false);
  const [railDropKey, setRailDropKey] = React.useState(null);
  // 系统文件拖入页面：整页/分环节成为上传落点
  const [fileDragActive, setFileDragActive] = React.useState(false);
  const fileDragDepthRef = React.useRef(0);
  const directFileDropRef = React.useRef(null);
  const dropGestureGuardRef = React.useRef(false);
  // 环节导航溢出与"展开全部"
  const railRef = React.useRef(null);
  const [railExpanded, setRailExpanded] = React.useState(false);
  const [railOverflow, setRailOverflow] = React.useState(false);
  // 桌面端：环节名被截断时可向右加宽导航
  const [railWide, setRailWide] = React.useState(false);
  const [railNameTruncated, setRailNameTruncated] = React.useState(false);

  // selection / delete
  const [deleteMode, setDeleteMode] = React.useState(false);
  const { selectedMap, selectedIndexes, clearSelection, replaceSelection, toggleSelection } = useAlbumSelection(photoMetas, getPhotoRecordId);
  const selectedCount = selectedIndexes.length;
  React.useEffect(() => {
    clearSelection();
    setDeleteMode(false);
  }, [projectId, currentUser?.id, shareUnitId, readOnly, clearSelection]);
  const [deletingPhotos, setDeletingPhotos] = React.useState(false);
  const [albumTransfer, setAlbumTransfer] = React.useState(null);
  const ownPhotosOnly = currentUser?.photoDeleteScope === 'own';
  const canDeleteItem = React.useCallback((meta) => canDeletePhoto(meta, currentUser, {
    readOnly, projectUnitId: project?.unitId
  }), [currentUser, readOnly, project?.unitId]);
  const canEditItem = React.useCallback((meta) => canEditMetadata(meta, currentUser, {
    readOnly, unitId: project?.unitId
  }), [currentUser, readOnly, project?.unitId]);
  const canEditAlbumInfo = canEditMetadata(project || initialProject, currentUser, { kind: 'album', readOnly });
  const hasPerm = React.useCallback((key) => userPermissions.includes(key) || canAny(key), [userPermissions]);
  const canUpdateProject = hasPerm('projects.update') && canEditAlbumInfo;
  const canUploadPhotos = !DISABLE_UPLOAD_FEATURE && (hasPerm('photos.upload') || hasPerm('upload.photo'));
  const canDeletePhotos = !DISABLE_DELETE_FEATURE && hasPerm('photos.delete') &&
  ['own', 'unit', 'organization'].includes(currentUser?.photoDeleteScope);
  const canDeleteProject = !DISABLE_DELETE_FEATURE && hasPerm('projects.delete');
  const canEditTags = hasPerm('tags.edit');
  const canEditPhotos = hasPerm('photos.edit');
  const canPackDownload = readOnly || hasPerm('photos.zip');
  const canEditFacePersonName = hasPerm('faces.label');
  const canSplitFacePerson = hasPerm('faces.merge');
  const canDeleteSelection = React.useMemo(() => {
    const selected = Object.keys(selectedMap || {});
    return selected.length > 0 && selected.every((index) => canDeleteItem(photoMetas?.[Number(index)]));
  }, [selectedMap, photoMetas, canDeleteItem]);

  const fileInputRef = React.useRef(null);
  const uploadDockRef = React.useRef(null);
  const dragPreviewRef = React.useRef(null);
  const photoMetasRef = React.useRef(photoMetas);
  const [hoveredPhotoIdx, setHoveredPhotoIdx] = React.useState(-1);
  const [dragActive, setDragActive] = React.useState(false);
  const [uploadHover, setUploadHover] = React.useState(false);

  const galleryRef = React.useRef(null);
  const [galleryWidth, setGalleryWidth] = React.useState(0);
  const [imageRatios, setImageRatios] = React.useState({});
  const ratioCacheRef = React.useRef({});
  const [galleryPrepared, setGalleryPrepared] = React.useState(false);
  const [galleryRenderLimit, setGalleryRenderLimit] = useNavigationState('galleryLimit', GALLERY_INITIAL_RENDER_LIMIT);
  const galleryMoreRef = React.useRef(null);
  const [detailImageReadyMap, setDetailImageReadyMap] = React.useState({});
  const timelineDefaultModeProjectRef = React.useRef(null);
  // image viewer
  const [viewerVisible, setViewerVisible] = React.useState(false);
  const [viewerDetailsVisible, setViewerDetailsVisible] = React.useState(() => typeof window !== 'undefined' && window.innerWidth > 900);
  const viewerAppearance = useViewerAppearance();
  const [viewerDirection, setViewerDirection] = React.useState(1);
  const [viewerIndex, setViewerIndex] = React.useState(0);
  const currentViewerIsVideo = React.useMemo(() => isVideoMeta(photoMetas?.[viewerIndex]), [photoMetas, viewerIndex]);
  // 限定翻页序列（photoMetas 索引数组）：拍照找我等场景只在命中集合内切换；null=整册顺序
  const [viewerSeq, setViewerSeq] = React.useState(null);
  const [viewerEnableOpenZoom, setViewerEnableOpenZoom] = React.useState(false);
  // whether viewer currently shows the original image (toggle per viewer open/index)
  const [viewerShowOriginal, setViewerShowOriginal] = React.useState(false);
  const [viewerFaceOverlayVisible, setViewerFaceOverlayVisible] = React.useState(false);
  const [viewerFaceMap, setViewerFaceMap] = React.useState({});
  const [viewerFaceErrorMap, setViewerFaceErrorMap] = React.useState({});
  const [directMediaUrlMap, setDirectMediaUrlMap] = React.useState({});
  const directMediaRequestRef = React.useRef({});
  const faceRead = React.useMemo(() => createPhotoFaceRead((id, signal) =>
    getPhotoFaces(id, {projectId, signal}).then(normalizeFaceDetections)), [projectId]);
  React.useEffect(() => () => faceRead.invalidate(), [faceRead]);
  const invalidateViewerFaces = React.useCallback(ids => {
    faceRead.invalidate(ids);
    function withoutChanged(previous) {
      if (!ids) return {};
      const next = { ...previous };
      for (const id of ids) delete next[id];
      return next;
    }
    setViewerFaceMap(withoutChanged);
    setViewerFaceErrorMap(withoutChanged);
  }, [faceRead]);
  const activeFaceRead = React.useRef(null);
  const [viewerImageNaturalMap, setViewerImageNaturalMap] = React.useState({});
  const [facePersonVisible, setFacePersonVisible] = React.useState(false);
  const [facePersonLoading, setFacePersonLoading] = React.useState(false);
  const [facePersonError, setFacePersonError] = React.useState('');
  const [facePersonData, setFacePersonData] = React.useState(null);
  const [facePersonHeroPhoto, setFacePersonHeroPhoto] = React.useState(null);
  const [facePersonEditName, setFacePersonEditName] = React.useState('');
  const [facePersonSaving, setFacePersonSaving] = React.useState(false);
  const [facePersonNameConflict, setFacePersonNameConflict] = React.useState(null);
  const [facePersonPhotosLoading, setFacePersonPhotosLoading] = React.useState(false);
  const [facePersonPhotosError, setFacePersonPhotosError] = React.useState('');
  const facePersonRequestRef = React.useRef(null);
  const faceSplitRequestRef = React.useRef(null);
  const facePersonPageRequestRef = React.useRef(null);
  React.useEffect(() => () => {
    facePersonRequestRef.current?.abort();
    facePersonRequestRef.current = null;
    faceSplitRequestRef.current?.abort();
  }, [projectId]);
  const [faceMergeVisible, setFaceMergeVisible] = React.useState(false);
  // 系统认错人了？——人物拆分（select=勾种子脸，preview=预览两组归属）
  const [faceSplitMode, setFaceSplitMode] = React.useState(null);
  const [faceSplitFaces, setFaceSplitFaces] = React.useState([]);
  const [faceSplitTotal, setFaceSplitTotal] = React.useState(0);
  const [faceSplitHasMore, setFaceSplitHasMore] = React.useState(false);
  const [faceSplitNextPage, setFaceSplitNextPage] = React.useState(2);
  const [faceSplitLoading, setFaceSplitLoading] = React.useState(false);
  const [faceSplitLoadingMore, setFaceSplitLoadingMore] = React.useState(false);
  const [faceSplitSeedIds, setFaceSplitSeedIds] = React.useState(() => new Set());
  const [faceSplitPreviewing, setFaceSplitPreviewing] = React.useState(false);
  const [faceSplitPreview, setFaceSplitPreview] = React.useState(null);
  const [faceSplitMoveIds, setFaceSplitMoveIds] = React.useState(() => new Set());
  const [faceSplitNewName, setFaceSplitNewName] = React.useState('');
  const [faceSplitSubmitting, setFaceSplitSubmitting] = React.useState(false);
  const [faceSplitConfirming, setFaceSplitConfirming] = React.useState(false);
  const faceSplitSubmittingRef = React.useRef(false);
  const faceSplitConfirmRef = React.useRef(null);
  const [faceSplitError, setFaceSplitError] = React.useState('');
  React.useEffect(() => {
    if (faceSplitConfirming) {
      faceSplitConfirmRef.current?.focus({ preventScroll: true });
      faceSplitConfirmRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [faceSplitConfirming]);
  // parsed photo tags and descriptions indexed by photo ID
  const [photoTagsMap, setPhotoTagsMap] = React.useState({});
  const [photoDescMap, setPhotoDescMap] = React.useState({});
  const [photoAnalysisPendingMap, setPhotoAnalysisPendingMap] = React.useState({});
  const photoPolling = React.useMemo(() => createPhotoStatusPolling(getPhotoById),
    [projectId, readOnly, currentUser?.id, shareUnitId]);
  const viewerVideoRef = React.useRef(null);
  const pendingVideoSeek = React.useRef(null);
  const [viewerVideoAnalysisMap, setViewerVideoAnalysisMap] = React.useState({});
  const [viewerVideoAnalysisLoadingMap, setViewerVideoAnalysisLoadingMap] = React.useState({});
  const [viewerVideoAnalysisExpanded, setViewerVideoAnalysisExpanded] = React.useState(false);
  // AI selection mode toggle
  const [showAILabels, setShowAILabels] = React.useState(false);
  // AI quality labels (recommended/medium/rejected) indexed by photo ID
  const [photoAILabelMap, setPhotoAILabelMap] = React.useState({});
  // viewer-based photo edit (tags & description)
  const [viewerEditSaving, setViewerEditSaving] = React.useState(false);
  const [viewerEditError, setViewerEditError] = React.useState('');
  const viewerEditRequest = React.useRef(null);
  const [draftTags, setDraftTags] = React.useState(null);
  const [viewerEditTagInput, setViewerEditTagInput] = React.useState('');
  const [draftDescription, setDraftDescription] = React.useState(null);
  const [photoAdjustmentsMap, setPhotoAdjustmentsMap] = React.useState({});
  const [viewerToneVisible, setViewerToneVisible] = React.useState(false);
  const [viewerToneLoading, setViewerToneLoading] = React.useState(false);
  const [viewerToneBaseRevision, setViewerToneBaseRevision] = React.useState(null);
  const [viewerToneMode, setViewerToneMode] = React.useState('tone');
  const [viewerToneAspect, setViewerToneAspect] = React.useState(undefined);
  const [viewerToneSourceSize, setViewerToneSourceSize] = React.useState(null);
  const [viewerToneDraft, setViewerToneDraft] = React.useState(() => normalizePhotoAdjustments(DEFAULT_PHOTO_ADJUSTMENTS));
  const [viewerToneSaving, setViewerToneSaving] = React.useState(false);
  const [viewerToneAnalyzing, setViewerToneAnalyzing] = React.useState(false);
  const [viewerToneError, setViewerToneError] = React.useState('');
  const [viewerToneAnalysis, setViewerToneAnalysis] = React.useState(null);
  const [viewerToneComparison, setViewerToneComparison] = React.useState('adjusted');
  const [viewerToneHoldingOriginal, setViewerToneHoldingOriginal] = React.useState(false);
  const [viewerToneFacesLoading, setViewerToneFacesLoading] = React.useState(false);
  const viewerToneComparing = viewerToneComparison === 'original';
  const [viewerToneHistory, setViewerToneHistory] = React.useState({ past: [], future: [] });
  const toneGestureRef = React.useRef(false);
  const toneDraftsRef = React.useRef(new Map());
  const [internalGalleryMode, setInternalGalleryMode] = React.useState('masonry'); // 'grid' | 'masonry'
  const galleryMode = controlledGalleryMode || internalGalleryMode;
  const handleGalleryModeChange = React.useCallback((nextMode) => {
    if (onGalleryModeChange) onGalleryModeChange(nextMode);
    if (!controlledGalleryMode) setInternalGalleryMode(nextMode);
  }, [onGalleryModeChange, controlledGalleryMode]);

  // similarity modal (相似照片分组)
  const [simModalVisible, setSimModalVisible] = React.useState(false);
  const [simLoading, setSimLoading] = React.useState(false);
  const [simGroups, setSimGroups] = React.useState(null);
  const [simPhotos, setSimPhotos] = React.useState({}); // id -> meta
  const [simError, setSimError] = React.useState(null);
  const [simDeleteMode, setSimDeleteMode] = React.useState(false);
  const [simSelectedMap, setSimSelectedMap] = React.useState({}); // id -> true
  const simSelectedIds = React.useMemo(() => Object.keys(simSelectedMap), [simSelectedMap]);
  const [simDeleting, setSimDeleting] = React.useState(false);
  const simRequestRef = React.useRef(null);
  React.useEffect(() => {
    setSimGroups(null);setSimPhotos({});setSimError(null);setSimLoading(false);
    setSimSelectedMap({});setSimModalVisible(false);
    return () => {simRequestRef.current?.controller.abort();simRequestRef.current = null;};
  }, [projectId, readOnly, currentUser?.id, shareUnitId]);
  // 合影救场（查看器入口）状态机：null | { phase: 'loading'|'pick'|'running'|'done'|'noop'|'failed'|'nogroup', ... }
  const [viewerRescue, setViewerRescue] = React.useState(null);
  const isMobile = useMaxWidth(768);
  const viewerPointerRef = React.useRef({ active: false, pointerId: null, startX: 0, startY: 0 });
  const setSearchKeyword = value => navigatePhotoSearch(value, { replace: routeParams.has('q') });
  const [searching, setSearching] = React.useState(false);
  const [searchError, setSearchError] = React.useState('');
  const [searchMeta, setSearchMeta] = React.useState(null);
  const [searchPhase, setSearchPhase] = React.useState('idle');
  const [searchRefresh, setSearchRefresh] = React.useState(0);
  const [searchRelated, setSearchRelated] = React.useState(false);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchPage, setSearchPage] = React.useState(1);
  const [searchHasMore, setSearchHasMore] = React.useState(false);
  const [searchTotal, setSearchTotal] = React.useState(null);
  const searchResultsRef = React.useRef([]);
  const searchPageStart = React.useRef(null);
  const [actionSheetOpen, setActionSheetOpen] = React.useState(false);
  const [mediaFilter, setMediaFilter] = useNavigationState('albumMediaFilter', 'all');
  const [onlyOwnUploads, setOnlyOwnUploads] = useNavigationState('albumOwnUploads', false);
  const filterUserRef = React.useRef(currentUser?.id);
  React.useEffect(() => {
    if (filterUserRef.current !== currentUser?.id) setOnlyOwnUploads(false);
    filterUserRef.current = currentUser?.id;
  }, [currentUser?.id, setOnlyOwnUploads]);
  const searchReqSeqRef = React.useRef(0);
  const hasSearchedRef = React.useRef(false);

  React.useEffect(() => {
    setActionSheetOpen(false);
    setSearchOpen(false);
  }, [projectId]);

  React.useEffect(() => {
    if (!actionSheetOpen) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') setActionSheetOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actionSheetOpen]);

  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    document.body.classList.toggle('mamage-detail-actions-open', actionSheetOpen);
    return () => document.body.classList.remove('mamage-detail-actions-open');
  }, [actionSheetOpen]);


  React.useEffect(() => photoPolling.attach(), [photoPolling]);

  React.useEffect(() => {
    photoMetasRef.current = Array.isArray(photoMetas) ? photoMetas : [];
  }, [photoMetas]);

  const applyGalleryMetas = React.useCallback((nextMetas) => {
    const normalized = Array.isArray(nextMetas) ? nextMetas.filter(meta => meta && getPhotoThumbCandidate(meta)) : [];
    photoMetasRef.current = normalized;
    setPhotoMetas(normalized);
    setImages(normalized.map(meta => meta.thumbSrc || resolveAssetUrl(getPhotoThumbCandidate(meta))));
  }, []);

  const applyImportedSourceTitle = React.useCallback((sourceTitle) => {
    setProject((prev) => {
      const pendingTitle = prev?.meta?._pendingExternalImportTitle;
      const currentTitle = prev?.title ?? prev?.projectName ?? prev?.name;
      if (!pendingTitle || currentTitle !== pendingTitle || !sourceTitle) return prev;
      const meta = { ...prev.meta };
      delete meta._pendingExternalImportTitle;
      return { ...prev, title: sourceTitle, projectName: sourceTitle, name: sourceTitle, meta };
    });
  }, []);

  React.useEffect(() => {
    if (initialProject) {
      setProject((prev) => {
        if (!prev || initialProject.id && prev.id !== initialProject.id) {
          return initialProject;
        }
        return prev;
      });
      if (!activeAlbumSearch.current && initialProject.images && initialProject.images.length) {
        setImages((prev) => prev.length ? prev : initialProject.images.map((it) => resolveAssetUrl(getPhotoThumbCandidate(it))));
        setPhotoMetas((prev) => prev.length ? prev : initialProject.images.map((it) => typeof it === 'string' ? { url: it } : { ...it, thumbSrc: resolveAssetUrl(getPhotoThumbCandidate(it)), originalSrc: resolveAssetUrl(getPhotoOriginalCandidate(it)), playbackSrc: resolveAssetUrl(getVideoPlaybackCandidate(it)) }));
      }
    }
  }, [initialProject]);

  const uploadTimelineSections = React.useMemo(() => {
    const sourceProject = project || initialProject || null;
    return normalizeTimelineSections(sourceProject?.timelineSections || sourceProject?.timeline_sections || []);
  }, [project, initialProject]);

  const uploadTimelineEnabled = React.useMemo(() => {
    const sourceProject = project || initialProject || null;
    const meta = sourceProject?.meta && typeof sourceProject.meta === 'object' ? sourceProject.meta : {};
    return Boolean(sourceProject?.timelineEnabled || sourceProject?.timeline_enabled || meta.timelineEnabled || uploadTimelineSections.length);
  }, [project, initialProject, uploadTimelineSections]);

  React.useEffect(() => {
    if (!uploadTimelineEnabled || !uploadTimelineSections.length) {
      setSelectedUploadSectionId('');
      return;
    }
    setSelectedUploadSectionId((prev) => {
      if (prev && uploadTimelineSections.some((section) => String(section.id) === String(prev))) return prev;
      const first = uploadTimelineSections.find((section) => section.id);
      return first ? String(first.id) : '';
    });
  }, [uploadTimelineEnabled, uploadTimelineSections]);

  const selectedUploadSection = React.useMemo(() => {
    if (!selectedUploadSectionId) return null;
    return uploadTimelineSections.find((section) => String(section.id) === String(selectedUploadSectionId)) || null;
  }, [uploadTimelineSections, selectedUploadSectionId]);

  const stagingCountBySectionId = React.useMemo(() => {
    const counts = new Map();
    staged.forEach(({sectionId}) => counts.set(sectionId, (counts.get(sectionId) || 0) + 1));
    return counts;
  }, [staged]);
  const hasUnassignedStagedFiles = Boolean(stagingCountBySectionId.get(''));
  const stagedUploadGroups = React.useMemo(() => {
    const groups = uploadTimelineEnabled ? uploadTimelineSections.map(section => ({
      key: String(section.id || section.key), sectionId: String(section.id || ''),
      name: section.name || '未命名环节', sectionTime: section.sectionTime || '',
      active: String(section.id || '') === String(selectedUploadSectionId || ''), items: [],
    })) : [];
    return groupStagedFiles(staged, groups, {key:groups.length ? 'unassigned' : 'all', sectionId:'',
      name:groups.length ? '未选择环节' : '待上传照片', sectionTime:'', active:!groups.length, items:[]});
  }, [staged, uploadTimelineEnabled, uploadTimelineSections, selectedUploadSectionId]);

  const stagedSectionOptions = React.useMemo(() => stagedUploadGroups.filter(group => group.sectionId), [stagedUploadGroups]);
  const upsertVideoUploadPlaceholder = React.useCallback((event, state = 'processing') => {
    const file = event && event.file;
    if (!file || !isVideoMeta(file)) return;
    const fileKey = getUploadFileKey(file);
    if (!fileKey) return;
    const row = staged.find(item => item.key === fileKey);
    const placeholderSrc = row?.preview || `pending-video://${fileKey}`;
    const sectionId = row?.sectionId || '';
    const placeholderId = `pending-video-${fileKey}`;
    const placeholderMeta = {
      id: placeholderId,
      photoId: placeholderId,
      uploadPlaceholder: true,
      clientUploadKey: fileKey,
      uploadState: state === 'failed' ? 'failed' : 'video-processing',
      mediaType: 'video',
      media_type: 'video',
      type: 'video',
      title: file.name || '视频',
      fileName: file.name || '视频',
      fileSize: file.size || 0,
      timelineSectionId: sectionId || undefined,
      timeline_section_id: sectionId || undefined,
      thumbSrc: placeholderSrc,
      thumbUrl: placeholderSrc,
      originalSrc: placeholderSrc,
      originalUrl: placeholderSrc,
      url: placeholderSrc
    };
    const current = Array.isArray(photoMetasRef.current) ? photoMetasRef.current : [];
    const existingIndex = current.findIndex((meta) => isVideoUploadPlaceholder(meta) && meta.clientUploadKey === fileKey);
    if (state === 'failed' && existingIndex < 0) return;
    const next = existingIndex >= 0 ?
    current.map((meta, index) => index === existingIndex ? { ...(meta || {}), ...placeholderMeta } : meta) :
    [placeholderMeta, ...current];
    applyGalleryMetas(next);
  }, [applyGalleryMetas, staged]);

  const removeVideoUploadPlaceholder = React.useCallback((file) => {
    const fileKey = getUploadFileKey(file);
    if (!fileKey) return;
    const current = Array.isArray(photoMetasRef.current) ? photoMetasRef.current : [];
    const next = current.filter((meta) => !(isVideoUploadPlaceholder(meta) && meta.clientUploadKey === fileKey));
    if (next.length !== current.length) applyGalleryMetas(next);
  }, [applyGalleryMetas]);

  // helper: construct aligned images (src strings) and metas (original objects) from project detail
  const buildImagesAndMetas = React.useCallback((detail) => {
    if (!detail) return { images: [], metas: [] };
    const items = [detail.images, detail.photos, detail.gallery].find(rows => Array.isArray(rows) && rows.length) || [];
    const photoIds = Array.isArray(detail.photo_ids) ? detail.photo_ids : Array.isArray(detail.photoIds) ? detail.photoIds : null;
    const records = new Map();
    if (items !== detail.photos && Array.isArray(detail.photos)) {
      for (const photo of detail.photos) {
        const id = getPhotoRecordId(photo);
        if (id) records.set(id, photo);
      }
    }
    const tagsMap = {};
    const descMap = {};
    const aiLabelMap = {};
    const adjustmentsMap = {};
    const metas = [];
    items.forEach((item, index) => {
      if (!item) return;
      const id = getPhotoRecordId(item) || photoIds?.[index];
      const record = records.get(String(id));
      const source = record ? { ...(typeof item === 'string' ? { url: item } : item), ...record } : item;
      const meta = normalizeProjectImageMeta(source);
      if (!meta.thumbSrc) return;
      meta.id = meta.id || id;
      metas.push(meta);
      if (!meta.id) return;
      const semantic = extractPhotoSemantic(meta);
      if (Object.hasOwn(meta, 'tags')) {
        tagsMap[meta.id] = semantic.tags;
      }
      if (Object.hasOwn(meta, 'tags') || getPhotoAiScore(meta) !== null) aiLabelMap[meta.id] = semantic.aiLabel;
      if (Object.hasOwn(meta, 'description') || Object.hasOwn(meta, 'desc')) {
        descMap[meta.id] = Object.hasOwn(meta, 'description') ? meta.description ?? '' : meta.desc ?? '';
      }
      if (Object.hasOwn(meta, 'adjustments')) adjustmentsMap[meta.id] = normalizePhotoAdjustments(meta.adjustments);
    });
    // Omitted fields retain the prior value. Explicit empty fields clear it.
    if (Object.keys(tagsMap).length) {
      setPhotoTagsMap((prev) => ({ ...(prev || {}), ...tagsMap }));
    }
    if (Object.keys(descMap).length) {
      setPhotoDescMap((prev) => ({ ...(prev || {}), ...descMap }));
    }
    if (Object.keys(aiLabelMap).length) {
      setPhotoAILabelMap((prev) => ({ ...(prev || {}), ...aiLabelMap }));
    }
    if (Object.keys(adjustmentsMap).length) {
      setPhotoAdjustmentsMap((prev) => ({ ...(prev || {}), ...adjustmentsMap }));
    }
    return { images: metas.map(meta => meta.thumbSrc), metas };
  }, []);

  React.useEffect(() => {
    if (!projectId) return undefined;
    let canceled = false;

    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const detail = await getProjectById(projectId, {
          demo: readOnly,
          includeFaces: false,
          timeoutMs: PROJECT_DETAIL_TIMEOUT_MS
        });
        if (canceled) return;

        setProject(detail);
        if (activeAlbumSearch.current) return;

        const previewItems = Array.isArray(detail?.previewImages) ? detail.previewImages : [];
        let built = buildImagesAndMetas(detail);
        if (!built.images.length) built = buildImagesAndMetas({ images: previewItems });
        if (!built.images.length) {
          const random = await fetchRandomByProject(projectId, 30);
          if (canceled || activeAlbumSearch.current) return;
          const randomList = Array.isArray(random?.list) ? random.list : Array.isArray(random) ? random : [];
          built = buildImagesAndMetas({ images: randomList });
          if (!built.images.length) built = buildImagesAndMetas({ images: initialProject?.images || [] });
        }
        setPhotoMetas(built.metas);
        setImages(built.images);
        setLoading(false);

        // Older album responses may omit photographer names. A late lookup should
        // only fill missing names on the current rows, preserving edits and selection.
        const ownerId = meta => String(meta.photographerId || meta.userId || meta.ownerId || '');
        const missing = [...new Set(built.metas.filter(meta => !meta.photographerName).map(ownerId).filter(Boolean))];
        for (let start = 0; start < missing.length && !canceled; start += 4) {
          const names = new Map();
          await Promise.all(missing.slice(start, start + 4).map(async id => {
            try {
              const result = await getUser(id);
              const user = result.ok && result.data;
              const name = user && (user.name || user.username || user.displayName || user.display_name || user.realName);
              if (name) names.set(id, name);
            } catch { /* The photo remains usable without the directory entry. */ }
          }));
          if (!canceled && names.size) setPhotoMetas(current => current.map(meta => {
            const name = names.get(ownerId(meta));
            return name && !meta.photographerName ? { ...meta, photographerName: name } : meta;
          }));
        }
      } catch (err) {
        if (canceled) return;
        setError(err?.message || '获取项目详情失败');
        if (!activeAlbumSearch.current && initialProject?.images?.length) {
          const fallback = buildImagesAndMetas(initialProject);
          setImages(fallback.images);
          setPhotoMetas(fallback.metas);
        }
      } finally {
        if (!canceled) setLoading(false);
      }
    };

    load();

    return () => {
      canceled = true;
    };
  }, [projectId, initialProject, readOnly, buildImagesAndMetas]);

  React.useEffect(() => {
    if (!projectId || !loading || images.length > 0 || activeAlbumSearch.current) return undefined;
    let canceled = false;
    const timer = setTimeout(async () => {
      try {
        const random = await fetchRandomByProject(projectId, 30);
        if (canceled || activeAlbumSearch.current) return;
        const randomList = Array.isArray(random?.list) ? random.list : Array.isArray(random) ? random : [];
        if (!randomList.length) return;
        const built = buildImagesAndMetas({ images: randomList });
        if (!built.images.length) return;
        setPhotoMetas(built.metas);
        setImages(built.images);
        setError(null);
        setLoading(false);
      } catch (err) {


        // Keep the primary detail request in charge of the final error state.
      }}, 1600);return () => {
      canceled = true;
      clearTimeout(timer);
    };
  }, [projectId, loading, images.length, buildImagesAndMetas]);

  const galleryReadSequence = React.useRef(0);
  const reloadGalleryFromServer = React.useCallback(async ({ isCurrent, signal } = {}) => {
    if (!projectId) return;
    const sequence = ++galleryReadSequence.current;
    const detail = await getProjectById(projectId, {
      demo: readOnly,
      includeFaces: false,
      timeoutMs: PROJECT_DETAIL_TIMEOUT_MS, signal
    });
    if (sequence !== galleryReadSequence.current || (isCurrent && !isCurrent())) return;
    setProject(detail);
    if (activeAlbumSearch.current) return;
    const built = buildImagesAndMetas(detail);
    const previousById = new Map(photoMetasRef.current.map(meta => [getPhotoRecordId(meta), meta]));
    const metas = built.metas.map(meta => {
      if (!isVideoMeta(meta) || getVideoPlaybackCandidate(meta)) return meta;
      if (meta.processingStatus !== undefined || meta.processing_status !== undefined) return meta;
      const previous = previousById.get(getPhotoRecordId(meta));
      if (!getVideoUploadState(previous)) return meta;
      return { ...meta, processingStatus:previous.processingStatus || previous.processing_status || null,
        uploadState:previous.uploadState || previous.upload_state || null };
    });
    applyGalleryMetas(metas);
  }, [projectId, buildImagesAndMetas, readOnly, applyGalleryMetas]);

  const refreshAfterAlbumEdit = React.useCallback(async ({ quiet = false } = {}) => {
    if (activeAlbumSearch.current) {
      setSearchPage(1);
      setSearchRefresh(value => value + 1);
    }
    try {
      await reloadGalleryFromServer();
      return true;
    } catch {
      if (!quiet) Toast.warning('修改已保存，相册信息暂未刷新');
      return false;
    }
  }, [reloadGalleryFromServer]);

  const lastAlbumCopyReceipt = React.useRef(albumCopyReceipt);
  React.useEffect(() => {
    if (!albumCopyReceipt || lastAlbumCopyReceipt.current === albumCopyReceipt) return;
    lastAlbumCopyReceipt.current = albumCopyReceipt;
    if (String(albumCopyReceipt.targetProjectId) !== String(projectId)) return;
    if (searchKeyword.trim()) {
      setSearchPage(1);
      setSearchRefresh(value => value + 1);
      return;
    }
    let active = true;
    reloadGalleryFromServer({ isCurrent: () => active }).catch(() => {});
    return () => { active = false; };
  }, [albumCopyReceipt, projectId, searchKeyword, reloadGalleryFromServer]);

  const importedPhotoCursor = React.useMemo(() => photoMetas.reduce((max, photo) => {
    const id = Number(photo?.id);
    return Number.isSafeInteger(id) ? Math.max(max, id) : max;
  }, 0), [photoMetas]);

  const appendImportedPhotos = React.useCallback((photos) => {
    if (activeAlbumSearch.current) return;
    if (!photos?.length) return;
    const current = photoMetasRef.current || [];
    const ids = new Set(current.map((photo) => String(photo?.id)));
    const fresh = photos.filter((photo) => !ids.has(String(photo.id)));
    if (!fresh.length) return;
    const built = buildImagesAndMetas({ images: fresh });
    applyGalleryMetas([...current, ...built.metas]);
    setProject((prev) => prev ? {
      ...prev,
      photos: [...(prev.photos || []), ...fresh],
      photoCount: current.length + fresh.length
    } : prev);
  }, [applyGalleryMetas, buildImagesAndMetas]);

  const mergeImportedSections = React.useCallback((sections) => {
    if (!sections?.length) return;
    setProject((prev) => {
      if (!prev) return prev;
      const current = prev.timelineSections || [];
      if (current.length === sections.length && current.every((section, index) =>
      Number(section.id) === Number(sections[index].id) &&
      section.name === sections[index].name &&
      section.sectionTime === sections[index].sectionTime)) return prev;
      return { ...prev, timelineSections: sections, timelineEnabled: true,
        meta: { ...(prev.meta || {}), timelineEnabled: true } };
    });
  }, []);

  const mergePhotoAnalysisResult = React.useCallback((photo) => {
    const photoId = getPhotoRecordId(photo);
    if (!photoId) return false;
    const semantic = extractPhotoSemantic(photo);
    const normalized = normalizePhotoForGallery(photo);

    setPhotoTagsMap((prev) => ({ ...(prev || {}), [photoId]: semantic.tags }));
    setPhotoDescMap((prev) => ({ ...(prev || {}), [photoId]: semantic.description }));
    setPhotoAILabelMap((prev) => ({ ...(prev || {}), [photoId]: semantic.aiLabel }));

    if (normalized) {
      setPhotoMetas((prev) => {
        const list = Array.isArray(prev) ? prev : [];
        let changed = false;
        const next = list.map((meta) => {
          if (String(getPhotoRecordId(meta) || '') !== photoId) return meta;
          changed = true;
          return { ...(meta || {}), ...normalized.meta };
        });
        return changed ? next : list;
      });
    }

    if (!semantic.analysisPending) {
      setPhotoAnalysisPendingMap((prev) => {
        if (!prev || !prev[photoId]) return prev || {};
        const next = { ...prev };
        delete next[photoId];
        return next;
      });
    } else {
      setPhotoAnalysisPendingMap((prev) => ({ ...(prev || {}), [photoId]: true }));
    }

    return semantic.hasAnalysis || !semantic.analysisPending;
  }, []);

  const prependUploadedPhotos = React.useCallback((photos) => {
    const normalized = (Array.isArray(photos) ? photos : []).
    map(normalizePhotoForGallery).
    filter(Boolean);
    if (!normalized.length) return [];

    const patchesById = {};
    normalized.forEach(({ meta }) => {
      const photoId = getPhotoRecordId(meta);
      if (!photoId) return;
      patchesById[photoId] = meta;
      const semantic = extractPhotoSemantic(meta);
      setPhotoTagsMap((prev) => ({ ...(prev || {}), [photoId]: semantic.tags }));
      setPhotoDescMap((prev) => ({ ...(prev || {}), [photoId]: semantic.description }));
      setPhotoAILabelMap((prev) => ({ ...(prev || {}), [photoId]: semantic.aiLabel }));
      if (semantic.analysisPending) {
        setPhotoAnalysisPendingMap((prev) => ({ ...(prev || {}), [photoId]: true }));
      }
      if (meta.adjustments) {
        setPhotoAdjustmentsMap((prev) => ({ ...(prev || {}), [photoId]: normalizePhotoAdjustments(meta.adjustments) }));
      }
    });

    const currentMetas = Array.isArray(photoMetasRef.current) ? photoMetasRef.current : [];
    const existingIds = new Set(currentMetas.map((meta) => getPhotoRecordId(meta)).filter(Boolean));
    const freshMetas = normalized.
    filter(({ meta }) => !existingIds.has(getPhotoRecordId(meta))).
    map(({ meta }) => meta);
    const updatedExisting = currentMetas.map((meta) => {
      const photoId = getPhotoRecordId(meta);
      return photoId && patchesById[photoId] ? { ...(meta || {}), ...patchesById[photoId] } : meta;
    });
    const nextMetas = [...freshMetas, ...updatedExisting];
    applyGalleryMetas(nextMetas);
    return normalized.map(({ meta }) => getPhotoRecordId(meta)).filter(Boolean);
  }, [applyGalleryMetas]);

  const scheduleAnalysisPolling = React.useCallback((id) => {
    if (photoPolling.start('analysis', id, mergePhotoAnalysisResult)) {
      setPhotoAnalysisPendingMap((prev) => prev[id] ? prev : { ...prev, [id]: true });
    }
  }, [photoPolling, mergePhotoAnalysisResult]);

  const mergeVideoSemanticResult = React.useCallback((photo) => {
    const photoId = getPhotoRecordId(photo);
    if (!photoId) return { analysis: null, pending: false };
    const analysis = getVideoSemanticAnalysis(photo);
    const semantic = extractPhotoSemantic(photo);
    mergePhotoAnalysisResult(photo);
    if (analysis) {
      setViewerVideoAnalysisMap((prev) => ({ ...(prev || {}), [photoId]: analysis }));
    }
    return { analysis, pending: semantic.analysisPending };
  }, [mergePhotoAnalysisResult]);

  // 视频的总语义比缩略图标签晚得多；查看器独立轮询它，不能被已有标签提前判定为“已完成”。
  const scheduleVideoSemanticPolling = React.useCallback((id) => {
    const started = photoPolling.start('transcript', id, (photo) => {
      const { analysis, pending } = mergeVideoSemanticResult(photo);
      return analysis ? isVideoTranscriptFinal(analysis) : !pending;
    }, () => setViewerVideoAnalysisLoadingMap((prev) => ({ ...prev, [id]: false })));
    if (started) setViewerVideoAnalysisLoadingMap((prev) => ({ ...prev, [id]: true }));
  }, [photoPolling, mergeVideoSemanticResult]);

  const mergeVideoPlaybackResult = React.useCallback((photo) => {
    const photoId = getPhotoRecordId(photo);
    if (!photoId || !photo || !isVideoMeta(photo)) return false;
    const playbackSrc = resolveAssetUrl(getVideoPlaybackCandidate(photo));

    const currentMetas = Array.isArray(photoMetasRef.current) ? photoMetasRef.current : [];
    const nextMetas = currentMetas.map((meta) => {
      if (String(getPhotoRecordId(meta) || '') !== String(photoId)) return meta;
      const next = {
        ...(meta || {}),
        ...photo,
        thumbSrc: resolveAssetUrl(getPhotoThumbCandidate(photo)) || meta.thumbSrc || meta.thumbUrl,
        originalSrc: resolveAssetUrl(getPhotoOriginalCandidate(photo)) || meta.originalSrc || meta.url
      };
      // 直传视频会先有封面与语义状态，再完成播放转码；两阶段都要同步回相册。
      if (!playbackSrc) return next;
      return {
        ...next,
        playbackSrc,
        playbackUrl: photo.playbackUrl || photo.playback_url || meta.playbackUrl || meta.playback_url,
        playback_url: photo.playback_url || photo.playbackUrl || meta.playback_url || meta.playbackUrl,
        processingStatus: null,
        processing_status: null,
        uploadState: null,
        upload_state: null
      };
    });
    applyGalleryMetas(nextMetas);
    return Boolean(playbackSrc);
  }, [applyGalleryMetas]);

  const scheduleVideoPlaybackPolling = React.useCallback((id) => {
    photoPolling.start('playback', id, (photo) =>
      mergeVideoPlaybackResult(photo) || getVideoUploadState(photo) === 'failed');
  }, [photoPolling, mergeVideoPlaybackResult]);

  React.useEffect(() => {
    if (readOnly) return;
    const metas = Array.isArray(photoMetas) ? photoMetas : [];
    metas.forEach((meta) => {
      const photoId = getPhotoRecordId(meta);
      if (!photoId) return;
      const semantic = extractPhotoSemantic(meta);
      if (semantic.analysisPending && !semantic.hasAnalysis) {
        scheduleAnalysisPolling(photoId);
      }
      if (isVideoMeta(meta) && getVideoUploadState(meta) === 'processing') {
        scheduleVideoPlaybackPolling(photoId);
      }
    });
  }, [readOnly, photoMetas, scheduleAnalysisPolling, scheduleVideoPlaybackPolling]);

  const getPhotoSemanticState = React.useCallback((meta) => {
    const photoId = getPhotoRecordId(meta);
    const semantic = extractPhotoSemantic(meta);
    const hasMappedTags = photoId && Object.prototype.hasOwnProperty.call(photoTagsMap || {}, photoId);
    const mappedTags = hasMappedTags ? photoTagsMap[photoId] : undefined;
    const hasMappedDesc = photoId && Object.prototype.hasOwnProperty.call(photoDescMap || {}, photoId);
    const description = hasMappedDesc ? String(photoDescMap[photoId] || '').trim() : semantic.description;
    const tags = Array.isArray(mappedTags) ? mappedTags : semantic.tags;
    const hasAnalysis = Boolean(description || Array.isArray(tags) && tags.length);
    const aiStatus = semantic.aiStatus;
    const statusPending = ACTIVE_ANALYSIS_STATUSES.has(aiStatus);
    return {
      photoId,
      description,
      tags: Array.isArray(tags) ? tags : [],
      hasAnalysis,
      aiStatus,
      failed: semantic.analysisFailed,
      pending: Boolean(photoId && (photoAnalysisPendingMap[photoId] || statusPending) && !hasAnalysis)
    };
  }, [photoTagsMap, photoDescMap, photoAnalysisPendingMap]);

  React.useEffect(() => {
    setSearchError('');
    setSearchMeta(null);
    setSearchRelated(false);
    setSearchPhase('idle');
    setSearchPage(1);setSearchHasMore(false);setSearchTotal(null);searchResultsRef.current = [];
    setSearching(false);
    searchReqSeqRef.current = 0;
    hasSearchedRef.current = false;
  }, [projectId]);

  React.useEffect(() => {
    setSearchRelated(false);
    setSearchPage(1);
  }, [projectId, searchKeyword]);

  React.useEffect(() => {
    const controller = new AbortController();
    const seq = searchReqSeqRef.current + 1;
    searchReqSeqRef.current = seq;
    const last = searchPageStart.current;
    const samePage = last && last.page === searchPage && last.projectId === projectId
      && last.query === searchKeyword && last.related === searchRelated;
    const base = searchPage === 1 ? [] : samePage ? last.base : searchResultsRef.current;
    searchPageStart.current = { page:searchPage, projectId, query:searchKeyword, related:searchRelated, base };
    if (String(searchKeyword || '').trim() && projectId) {
      setSearching(true);setSearchPhase('starting');setSearchError('');setSearchMeta(null);
      if (searchPage === 1) {
        setImages([]);setPhotoMetas([]);searchResultsRef.current = [];setSearchTotal(null);setSearchHasMore(false);
        setDeleteMode(false);clearSelection();
      }
      hasSearchedRef.current = true;
    }
    const timer = setTimeout(async () => {
      const q = String(searchKeyword || '').trim();

      if (!q) {
        setSearchHasMore(false);setSearchTotal(null);searchResultsRef.current = [];
        setSearchError('');
        setSearchMeta(null);
        setSearchPhase('idle');
        if (!hasSearchedRef.current) {setSearching(false);return;}
        setSearching(true);
        try {
          await reloadGalleryFromServer({ signal:controller.signal, isCurrent: () => searchReqSeqRef.current === seq });
          if (searchReqSeqRef.current === seq) {
            hasSearchedRef.current = false;
          }
        } catch (err) {
          if (searchReqSeqRef.current !== seq) return;
          setSearchError({message:'恢复全部照片失败，请重试'});
        } finally {
          if (searchReqSeqRef.current === seq) setSearching(false);
        }
        return;
      }

      if (!projectId) return;
      setSearching(true);
      setSearchError('');
      setSearchMeta(null);
      let received = false;
      const applyResponse = (resp) => {
        if (controller.signal.aborted || searchReqSeqRef.current !== seq) return;
        const list = mergePhotoSearchPage(base, resp?.list);
        searchResultsRef.current = list;
        setSearchHasMore(Boolean(resp?.hasMore));setSearchTotal(resp?.total ?? null);
        received = received || list.length > 0;
        setSearchMeta(resp?.search || null);
        const gallery = buildImagesAndMetas({ photos: list });
        setImages(gallery.images);
        setPhotoMetas(gallery.metas);
        hasSearchedRef.current = true;
      };
      try {
        const resp = await searchPhotos({ q, projectId, page: searchPage, pageSize: 200, sort: 'relevance', smart: true,
          demo: readOnly, related: searchRelated, signal: controller.signal,
          onProgress: (event) => {
            if (controller.signal.aborted || searchReqSeqRef.current !== seq) return;
            if (event.type === 'results') {applyResponse(event.data);setSearchPhase('receiving');} else
            if (event.type === 'status') {setSearchPhase(event.phase);if (event.search) setSearchMeta(event.search);}
          }
        });
        applyResponse(resp);
        if (!controller.signal.aborted && searchReqSeqRef.current === seq) setSearchPhase('complete');
      } catch (err) {
        if (controller.signal.aborted) return;
        if (searchReqSeqRef.current !== seq) return;
        const failure = describeSearchFailure(err);
        if (!received || failure.scopeChanged) {
          setSearchMeta(null);
          if (failure.scopeChanged) {setImages([]);setPhotoMetas([]);searchResultsRef.current = [];setSearchTotal(null);}
        }
        setSearchPhase('error');
        setSearchHasMore(false);
        setSearchError(failure);
      } finally {
        if (!controller.signal.aborted && searchReqSeqRef.current === seq) setSearching(false);
      }
    }, 360);

    return () => {clearTimeout(timer);controller.abort();};
  }, [searchKeyword, searchRelated, searchRefresh, searchPage, projectId, reloadGalleryFromServer, readOnly, buildImagesAndMetas]);

  React.useEffect(() => {
    setUserPermissions(getPermissions());
  }, []);

  // ========== Upload / Edit / Selection handlers ==========
  const openUploadPicker = React.useCallback(() => {
    if (DISABLE_UPLOAD_FEATURE) {
      Toast.warning('上传功能已禁用');
      return;
    }
    setUploadMode(true);
  }, [DISABLE_UPLOAD_FEATURE]);

  const handleFilesSelected = React.useCallback((files, forcedSectionId) => {
    if (DISABLE_UPLOAD_FEATURE) {
      Toast.warning('上传功能已禁用');
      return;
    }
    if (uploading) {
      Toast.warning('正在上传，请等待完成');
      return;
    }
    const acceptedList = acceptedUploadFiles(files);
    if (!acceptedList.length) return;
    const fallbackSection = uploadTimelineSections.find((section) => section && section.id);
    const nextSectionId = String(forcedSectionId || selectedUploadSectionId || fallbackSection && fallbackSection.id || '');
    if (uploadTimelineEnabled && uploadTimelineSections.length && !nextSectionId) {
      Toast.warning('请先选择要上传的环节');
      setUploadMode(true);
      return;
    }
    if (uploadTimelineEnabled && nextSectionId && String(nextSectionId) !== String(selectedUploadSectionId || '')) {
      setSelectedUploadSectionId(nextSectionId);
    }
    add(acceptedList, uploadTimelineEnabled && uploadTimelineSections.length ? nextSectionId : '');
    setUploadMode(true);
    setUploadProgress(null);
  }, [DISABLE_UPLOAD_FEATURE, selectedUploadSectionId, uploadTimelineEnabled, uploadTimelineSections, uploading, add]);

  const cancelUpload = React.useCallback(() => {
    clear();
    setUploadMode(false);
    setUploading(false);
    setUploadProgress(null);
  }, [clear]);

  // 上传执行核心：staging 确认与"直接拖文件上传"共用
  React.useEffect(() => {
    if (!uploading) return undefined;
    const warnBeforeLeaving = (event) => {event.preventDefault();event.returnValue = '';};
    window.addEventListener('beforeunload', warnBeforeLeaving);
    return () => window.removeEventListener('beforeunload', warnBeforeLeaving);
  }, [uploading]);

  const performUploadGroups = React.useCallback(async (groupedFiles, filesForProgress, fromStaging = false) => {
    if (!projectId || uploadInFlight.current) return;
    uploadInFlight.current = true;
    setUploading(true);
    setUploadProgress(createInitialUploadProgress(filesForProgress));
    let autoCollapsedUpload = false;
    const shouldAutoCollapseForVideoProcessing = filesForProgress.length > 0 && filesForProgress.every((file) => isVideoMeta(file));
    try {
      const handleProgress = (event) => {
        if (event && event.phase === 'video-processing') {
          upsertVideoUploadPlaceholder(event, 'processing');
          if (shouldAutoCollapseForVideoProcessing) {
            autoCollapsedUpload = true;
            setUploadMode(false);
          }
        } else if (event?.phase === 'failed') {
          upsertVideoUploadPlaceholder(event, 'failed');
        }
        setUploadProgress((prev) => reduceUploadProgress(prev, event));
      };
      const results = await uploadFileGroups(groupedFiles, {projectId, onProgress:handleProgress});
      const succeeded = results.filter(row => row.status === 'fulfilled');
      const failed = results.filter(row => row.status === 'rejected');
      if (!fromStaging && failed.length) {
        const failedFiles = new Set(failed.map(row => row.file));
        for (const [sectionId, files] of groupedFiles) add(files.filter(file => failedFiles.has(file)), sectionId, false);
      }
      const remaining = applyResults(results);
      if (remaining) setUploadMode(true);
      else cancelUpload();
      if (!failed.length) Toast.success('上传成功');
      else if (!failed.some(row => row.error?.uploadCompletionUnknown)) {
        if (!succeeded.length) Toast.error(failed[0].error?.userMessage || '上传失败，可重试');
        else Toast.warning(`成功 ${succeeded.length} 个，${failed.length} 个可重试`);
      }

      if (succeeded.length > 0) {
        succeeded.forEach((result) => {
          if (result && result.file) removeVideoUploadPlaceholder(result.file);
        });
        const uploadedPhotos = succeeded.
        map((r) => r && (r.response || r.photo) || null).
        filter((photo) => !!getPhotoRecordId(photo));
        if (activeAlbumSearch.current) {
          setSearchPage(1);
          setSearchRefresh(value => value + 1);
        } else {
          const uploadedIds = prependUploadedPhotos(uploadedPhotos);
          uploadedIds.forEach(photoId => scheduleAnalysisPolling(photoId));
        }
        void reloadGalleryFromServer().catch(() => {});
      }
    } catch (err) {
      console.error('upload error', err);
      if (autoCollapsedUpload) setUploadMode(true);
      Toast.error(err && err.userMessage || '上传失败');
    } finally {
      uploadInFlight.current = false;
      setUploading(false);
    }
  }, [
  add, applyResults, projectId,
  cancelUpload,
  prependUploadedPhotos,
  upsertVideoUploadPlaceholder,
  removeVideoUploadPlaceholder,
  scheduleAnalysisPolling,
  reloadGalleryFromServer]
  );

  const confirmUpload = React.useCallback(async () => {
    if (DISABLE_UPLOAD_FEATURE) {
      Toast.warning('上传功能已禁用');
      return;
    }
    if (!stagingFiles.length || !projectId) return;
    if (uploadTimelineEnabled && uploadTimelineSections.length && hasUnassignedStagedFiles) {
      Toast.warning('还有照片未选择所属环节');
      return;
    }
    const groupedFiles = stagedFilesBySection(staged, uploadTimelineEnabled && uploadTimelineSections.length);
    await performUploadGroups(groupedFiles, stagingFiles, true);
  }, [
  stagingFiles,
  staged,
  projectId,
  DISABLE_UPLOAD_FEATURE,
  uploadTimelineEnabled,
  uploadTimelineSections,
  hasUnassignedStagedFiles,
  performUploadGroups]
  );

  // 弹窗内拖文件到具体环节后自动开始上传，与弹窗外直接拖拽的行为一致。
  // 用票据等 staging 状态落定再触发（confirmUpload 闭包依赖 stagingFiles，
  // effect 会在其重建后拿到最新值），避免同一 tick 里读到旧暂存列表。
  const [autoUploadTicket, setAutoUploadTicket] = React.useState(0);
  React.useEffect(() => {
    if (!autoUploadTicket) return;
    setAutoUploadTicket(0);
    confirmUpload();
  }, [autoUploadTicket, confirmUpload]);


  const openEdit = React.useCallback(() => {
    if (!canEditAlbumInfo) return;
    const p = project || initialProject || {};
    editOriginal.current = p;
    setEditTitle(p.title || p.projectName || p.name || '');
    setEditDescription(p.description || '');
    setEditEventDate(eventDateKey(p.eventDate || p.date));
    setEditTags(readAlbumTags(p));
    setEditVisible(true);
  }, [project, initialProject, canEditAlbumInfo]);

  const saveEdit = React.useCallback(async () => {
    if (!canEditAlbumInfo) return Toast.warning('只能修改自己创建或获共同编辑授权的相册');
    if (!projectId) return;
    if (!editTitle.trim()) return Toast.warning('相册名称为必填项');
    setEditSaving(true);
    try {
      const payload = albumEditPayload(editOriginal.current, {
        title: editTitle, description: editDescription, eventDate: editEventDate,
        tags: canUpdateProject || canEditTags ? editTags : undefined,
      });
      const receipt = await updateProject(projectId, payload);
      setProject(previous => ({ ...previous, ...payload, ...(receipt?.id ? receipt : {}),
        title:receipt?.projectName || payload.projectName, name:receipt?.projectName || payload.projectName }));
      Toast.success('已保存');
      setEditVisible(false);
      void refreshAfterAlbumEdit();
    } catch (err) {
      console.error('saveEdit error', err);
      const status = err && err.status ? err.status : err && err.cause && err.cause.status ? err.cause.status : null;
      if (status === 403) {
        Toast.error('没有修改权限，请联系相册创建人或管理员');
      } else if (status === 401) {
        try {localStorage.removeItem('mamage_jwt_token');} catch (e) {}
        Toast.error('请重新登录管理员账号');
        navigate('/login');
      } else if (status === 404) {
        Toast.warning('相册已不存在');
        if (typeof onBack === 'function') onBack(true);
      } else if (status && status >= 500) {
        Toast.error('服务器异常，请稍后重试');
      } else {
        Toast.error('保存失败');
      }
    } finally {
      setEditSaving(false);
    }
  }, [projectId, editTitle, editDescription, editEventDate, editTags, canEditAlbumInfo,
    refreshAfterAlbumEdit, canEditTags, canUpdateProject, onBack]);

  const updateTimelineRows = React.useCallback(update => {
    setProject(previous => {
      const album = previous || initialProject;
      if (!album) return previous;
      const rows = normalizeTimelineSections(album.timelineSections || album.timeline_sections || []);
      return {...album, timelineSections:update(rows)};
    });
  }, [initialProject]);

  const assignSection = React.useCallback(async (items, sectionId) => {
    if (assigningSection) return false;
    if (items.some(item => !canEditItem(item))) {
      Toast.warning('所选内容包含无权修改的照片或视频');
      return false;
    }
    const photoIds = [...new Set(items.map(getPhotoRecordId).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!photoIds.length) return false;
    if (photoIds.length > 500) { Toast.warning('每次最多可移动 500 张照片或视频'); return false; }
    setAssigningSection(true);
    try {
      const receipt = await assignPhotosTimelineSection(photoIds, sectionId);
      const missing = new Set((receipt.notFoundIds || []).map(Number));
      const moved = new Set(photoIds.filter(id => !missing.has(id)));
      const sectionName = uploadTimelineSections.find(section => String(section.id) === String(sectionId))?.name || '';
      applyGalleryMetas(photoMetasRef.current.map(meta => moved.has(Number(getPhotoRecordId(meta)))
        ? { ...meta, timelineSectionId:sectionId ?? '', timelineSectionName:sectionName } : meta));
      const action = sectionId == null ? '已移出环节' : sectionName ? '已移入「' + sectionName + '」' : '已移入环节';
      Toast.success(action + '（' + receipt.updated + ' 张）');
      void refreshAfterAlbumEdit();
      return true;
    } catch (err) {
      if (err?.status === 400 && String(err.body || '').includes('PHOTO_PROJECT_MISMATCH')) Toast.error('所选照片与环节不属于同一相册');
      else if (err?.status === 403) Toast.error('没有权限');
      else Toast.error(err.userMessage || '移动失败，请稍后重试');
      return false;
    } finally {
      setAssigningSection(false);
    }
  }, [assigningSection, canEditItem, uploadTimelineSections, applyGalleryMetas, refreshAfterAlbumEdit]);

  const handleAssignSelectedToSection = async sectionId => {
    if (await assignSection(selectedIndexes.map(index => photoMetas[index]), sectionId)) {
      setMoveSectionVisible(false);
      setDeleteMode(false);
      clearSelection();
    }
  };

  // 系统文件直接拖入：免打开上传弹窗，落点决定所属环节
  const handleDirectFileDrop = React.useCallback((e, sectionId) => {
    if (isMobile || !isExternalFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    fileDragDepthRef.current = 0;
    setFileDragActive(false);
    setRailDropKey(null);
    // 嵌套落点（占位区→环节区块→window）会让同一次松手触发多次；ref 同步守卫
    if (dropGestureGuardRef.current) return;
    dropGestureGuardRef.current = true;
    setTimeout(() => {dropGestureGuardRef.current = false;}, 600);
    if (!canUploadPhotos) {Toast.warning('当前账号没有上传权限');return;}
    if (uploading) {Toast.warning('正在上传中，请稍候再拖入');return;}
    const accepted = acceptedUploadFiles(e.dataTransfer?.files);
    if (!accepted.length) return;
    const key = uploadTimelineEnabled && uploadTimelineSections.length ? String(sectionId || '') : '';
    // 直接拖拽（未打开上传弹窗）也自动弹开上传界面，展示完整加载/进度面板；
    // 成功后 performUploadGroups→cancelUpload 会自动关闭，失败则保留弹窗展示失败明细。
    if (uploadTimelineEnabled && uploadTimelineSections.length) setSelectedUploadSectionId(key);
    setUploadMode(true);
    performUploadGroups(new Map([[key, accepted]]), accepted);
  }, [isMobile, canUploadPhotos, uploading, uploadTimelineEnabled, uploadTimelineSections, performUploadGroups]);

  React.useEffect(() => {directFileDropRef.current = handleDirectFileDrop;}, [handleDirectFileDrop]);

  // 拖拽照片放到左侧环节导航：批量移入该环节（未归类=移出）；拖入系统文件则直接上传到该环节
  const handleRailDrop = React.useCallback(async (e, group) => {
    if (isExternalFileDrag(e.dataTransfer)) {
      handleDirectFileDrop(e, group && group.id ? group.id : '');
      return;
    }
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    setRailDropKey(null);
    setPhotoDragActive(false);
    if (assigningSection) return;
    const items = readDraggedPhotos(e.dataTransfer);
    const byId = new Map(photoMetas.map(meta => [getPhotoRecordId(meta), meta]));
    await assignSection(items.map(item => byId.get(getPhotoRecordId(item))), group?.id || null);
  }, [assigningSection, assignSection, handleDirectFileDrop, photoMetas]);

  // 窗口级文件拖入侦测：进入相册页任意位置即提示可上传；
  // 无环节相册整页即落点，带环节相册在窗口级 drop 仅收尾（各环节区/导航各自处理）
  React.useEffect(() => {
    if (isMobile) {
      fileDragDepthRef.current = 0;
      setFileDragActive(false);setDragActive(false);setRailDropKey(null);
      return undefined;
    }
    if (!canUploadPhotos || typeof window === 'undefined') return undefined;
    const hasFiles = (e) => isExternalFileDrag(e.dataTransfer);
    const onEnter = (e) => {
      if (!hasFiles(e)) return;
      fileDragDepthRef.current += 1;
      setFileDragActive(true);
    };
    const onLeave = (e) => {
      if (!hasFiles(e)) return;
      fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
      if (!fileDragDepthRef.current) {setFileDragActive(false);setRailDropKey(null);}
    };
    const onOver = (e) => {if (hasFiles(e)) e.preventDefault();};
    const onDrop = (e) => {
      if (hasFiles(e) && !e.defaultPrevented) {
        e.preventDefault();
        const insideZone = e.target?.closest?.('[data-file-drop-zone="1"]');
        if (!insideZone && directFileDropRef.current) {
          // 无环节相册：整页任意位置松手都上传；带环节相册落到空白处 → 未归类
          directFileDropRef.current(e, '');
          return;
        }
      }
      fileDragDepthRef.current = 0;
      setFileDragActive(false);
      setRailDropKey(null);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('dragover', onOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [canUploadPhotos, isMobile]);

  const handleDeleteProject = React.useCallback(() => {
    if (!canDeleteProject || deletingProject) return;
    if (!projectId) return Toast.warning('无效的项目ID');
    Modal.confirm({
      title: '确认删除相册',
      okText: '删除相册',
      okButtonProps: { type: 'danger' },
      content: '删除后将不可恢复，且可能同时删除关联照片。确定要删除该相册吗？',
      onOk: async () => {
        setDeletingProject(true);
        try {
          await deleteProject(projectId, {
            headers: shareUnitId ? workspaceHeaders(shareUnitId) : undefined });
          Toast.success('相册已删除');
          if (typeof onBack === 'function') {
            onBack(true);
          }
        } catch (err) {
          console.error('deleteProject error', err);
          const status = err?.status ?? err?.cause?.status;
          if (status === 401) {
            try {localStorage.removeItem('mamage_jwt_token');} catch (e) {}
            Toast.error('登录已过期，请重新登录');
            navigate('/login');
          } else if (status === 403) {
            Toast.error(err.message === 'ORGANIZATION_PHOTO_ACCESS_REQUIRED'
              ? '相册包含他人上传的照片，需要查看组织内所有照片的权限才能删除' : '没有权限删除此相册');
          } else if (status === 404) {
            Toast.warning('相册不存在或无权访问');
            if (typeof onBack === 'function') onBack(true);
          } else if (status === 409 && err.message === 'COPY_IN_PROGRESS') {
            Toast.warning('相册里的照片正在转存，请等转存完成后再删除');
          } else if (err?.code === 'PROJECT_DELETE_UNCONFIRMED') {
            Toast.error(err.message);
          } else if (status && status >= 500) {
            Toast.error('服务器异常，请稍后重试');
          } else {
            Toast.error('删除失败');
          }
        } finally {
          setDeletingProject(false);
        }
      }
    });
  }, [projectId, onBack, canDeleteProject, deletingProject, shareUnitId]);

  const mediaFilteredIndexes = React.useMemo(() => {
    const total = Array.isArray(images) ? images.length : 0;
    const indexes = [];
    for (let i = 0; i < total; i += 1) {
      const meta = photoMetas?.[i] || {};
      if (onlyOwnUploads && !isPhotoUploadedBy(meta, currentUser?.id)) continue;
      const isVideo = isVideoMeta(meta);
      if (mediaFilter === 'video' && !isVideo) continue;
      if (mediaFilter === 'image' && isVideo) continue;
      indexes.push(i);
    }
    return indexes;
  }, [images, photoMetas, mediaFilter, onlyOwnUploads, currentUser?.id]);

  const allSelected = mediaFilteredIndexes.length > 0 && mediaFilteredIndexes.every(index => selectedMap[index]);

  const toggleOwnUploadFilter = React.useCallback(() => {
    const next = !onlyOwnUploads;
    setOnlyOwnUploads(next);
    if (next) replaceSelection(selectedIndexes.filter(index => isPhotoUploadedBy(photoMetas[index], currentUser?.id)));
    setActionSheetOpen(false);
  }, [onlyOwnUploads, selectedIndexes, replaceSelection, photoMetas, currentUser?.id, setOnlyOwnUploads]);

  const toggleDeleteMode = React.useCallback(() => {
    setDeleteMode(!deleteMode);
    if (deleteMode) clearSelection();
  }, [deleteMode, clearSelection]);

  const toggleSelect = React.useCallback(index => toggleSelection([index]), [toggleSelection]);
  const toggleSelectAll = () => toggleSelection(mediaFilteredIndexes);
  const selectOwnUploads = () => replaceSelection(mediaFilteredIndexes.filter(index => canDeleteItem(photoMetas[index])));

  const getTimelineSectionSelectionIndexes = (sectionId) =>
    mediaFilteredIndexes.filter(index => getPhotoTimelineSectionId(photoMetas[index]) === String(sectionId ?? ''));
  const toggleSelectTimelineSection = sectionId => toggleSelection(getTimelineSectionSelectionIndexes(sectionId));

  const confirmDelete = React.useCallback(() => {
    if (DISABLE_DELETE_FEATURE) {
      Toast.warning('删除功能已禁用');
      return;
    }
    const indexes = selectedIndexes;
    if (!indexes.length) return Toast.warning('请先选择照片或视频');
    if (indexes.some((index) => !canDeleteItem(photoMetas?.[index]))) {
      return Toast.warning('只能删除自己上传的照片和视频，请取消其他人的选择');
    }
    const ids = indexes.map((i) => {
      const meta = photoMetas && photoMetas[i] || null;
      if (!meta) return null;
      return meta.id || meta.photoId || meta.photo_id || null;
    }).filter(Boolean);
    if (!ids.length) return Toast.warning('所选照片没有可删除的 ID');

    Modal.confirm({
      title: '确认删除所选照片',
      okText: '删除所选内容',
      okButtonProps: { type: 'danger' },
      content: `删除后不可恢复，确定要删除所选的 ${ids.length} 项照片或视频吗？`,
      onOk: async () => {
        setDeletingPhotos(true);
        try {
          const res = await deletePhotos(ids);
          // res expected to be { deletedIds: [], notFoundIds: [] } or similar
          const deleted = res && (res.deletedIds || res.deleted || res.deleted_ids) || [];
          const notFound = res && (res.notFoundIds || res.not_found_ids || res.notFound || []) || [];
          if (Array.isArray(deleted) && deleted.length > 0) {
            Toast.success(`已删除 ${deleted.length} 张`);
          } else {
            Toast.success('删除成功');
          }
          if (Array.isArray(notFound) && notFound.length > 0) {
            Toast.warning('部分照片已不存在');
          }
          // 主画廊删过照片后相似分组缓存作废，下次打开重新拉取
          setSimGroups(null);
          setSimPhotos({});
          const removed = new Set([deleted, notFound].filter(Array.isArray).flat().map(String));
          if (removed.size) applyGalleryMetas(photoMetasRef.current.filter(meta => !removed.has(getPhotoRecordId(meta))));
          if (activeAlbumSearch.current) { setSearchPage(1); setSearchRefresh(value => value + 1); }
          void reloadGalleryFromServer().catch(() => {});
          setDeleteMode(false);clearSelection();
        } catch (err) {
          console.error('delete error', err);
          // handle different status codes if available
          const status = err && err.status ? err.status : err && err.cause && err.cause.status ? err.cause.status : null;

          if (status === 400) {
            Toast.warning('请选择至少一张照片');
          } else if (status === 401) {
            // clear token and redirect to login
            try {localStorage.removeItem('mamage_jwt_token');} catch (e) {}
            Toast.error('权限不足或登录已过期，请重新登录或联系管理员');
            navigate('/login');
          } else {
            Toast.error(getPhotoDeleteErrorMessage(err));
          }
        } finally {
          setDeletingPhotos(false);
        }
      }
    });
  }, [selectedIndexes, photoMetas, canDeleteItem, DISABLE_DELETE_FEATURE, applyGalleryMetas, reloadGalleryFromServer, clearSelection]);

  // ========== Download helpers ==========

  const openAlbumTransfer = () => {
    const selection = selectedIndexes.map(index => photoMetas[index]);
    const prepared = prepareAlbumPhotoSelection(selection.map(meta => meta && ({
      id: getPhotoRecordId(meta), mediaType: isVideoMeta(meta) ? 'video' : 'image'
    })));
    if (!prepared.photoIds.length) return Toast.warning('请选择已入库的照片，此操作不支持视频');
    const ids = new Set(prepared.photoIds);
    const unitId = shareUnitId || currentUser?.activeUnitId || null;
    const allowMove = canDeletePhotos && Number(project?.unitId || 0) === Number(unitId || 0) &&
      selection.filter(meta => !isVideoMeta(meta) && ids.has(Number(getPhotoRecordId(meta)))).every(canDeleteItem);
    setAlbumTransfer({ ...prepared, unitId, allowMove });
  };

  const handleAlbumTransferComplete = ({ mode, photoIds }) => {
    setDeleteMode(false);clearSelection();
    if (mode !== 'move') return;
    const moved = new Set(photoIds.map(String));
    const remaining = meta => !moved.has(String(getPhotoRecordId(meta)));
    applyGalleryMetas(photoMetasRef.current.filter(remaining));
    setSimGroups(null);
    setSimPhotos({});
    clearDirectMediaUrlCache();
    if (searchKeyword.trim()) {
      setSearchPage(1);
      setSearchRefresh(value => value + 1);
    } else {
      reloadGalleryFromServer().catch(() => {});
    }
  };

  const getDownloadAdjustmentForMeta = React.useCallback((meta) => {
    const photoId = getPhotoRecordId(meta);
    return normalizePhotoAdjustments(photoId && photoAdjustmentsMap[photoId] || meta?.adjustments || DEFAULT_PHOTO_ADJUSTMENTS);
  }, [photoAdjustmentsMap]);

  const buildDownloadBaseName = React.useCallback((meta, index) => {
    if (isVideoMeta(meta)) {
      const parts = [...new Set([project?.name || project?.title || initialProject?.name || initialProject?.title,
      meta?.timelineSectionName, meta?.title || meta?.name].filter(Boolean).
      map((value) => String(value).replace(/\.[a-z0-9]{2,8}$/i, '')))];
      const chars = Array.from(parts.join('_').replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').replace(/^[. ]+|[. ]+$/g, ''));
      while (new TextEncoder().encode(chars.join('')).byteLength > 180) chars.pop();
      return `${chars.join('') || 'MaMage_video'}_${meta?.id || index + 1}`;
    }
    return String(meta?.title || meta?.name || `photo-${meta?.id || index + 1}`).
    replace(/[\\/:*?"<>|]/g, '_').
    slice(0, 64) || `photo-${index + 1}`;
  }, [project, initialProject]);

  const canvasToBlob = React.useCallback((canvas, type = 'image/jpeg', quality = 0.94) => new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);else
      reject(new Error('无法生成下载图片'));
    }, type, quality);
  }), []);

  const fetchDownloadPixelSource = React.useCallback(async (photoId) => {
    if (!photoId) return null;
    const token = getToken();
    const pixelUrl = `${BASE_URL || ''}/api/photos/${encodeURIComponent(String(photoId))}/pixel-source?variant=original`;
    const response = await fetch(pixelUrl, {
      method: 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      credentials: 'same-origin'
    });
    if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? '无权读取照片像素' : '无法读取照片像素');
    return response.blob();
  }, []);

  const fetchRenderedPhotoBlob = React.useCallback(async (photoId, adjustments, options = {}) => {
    return requestRenderedToneBlob(photoId, adjustments, {
      variant: options.variant || 'original',
      maxSize: options.maxSize || 4096,
      format: options.format || 'jpeg',
      quality: options.quality || 96,
      cache: false
    });
  }, []);

  const downloadRenderedPhoto = React.useCallback(async (meta, index, options = {}) => {
    const url = meta?.originalSrc || meta?.url || meta?.thumbSrc || images[index];
    if (!url) throw new Error('无法获取媒体资源');
    const adjustments = options.adjustments || getDownloadAdjustmentForMeta(meta);
    const baseName = buildDownloadBaseName(meta, index);

    if (isVideoMeta(meta) || options.forceOriginal || isDefaultPhotoAdjustments(adjustments)) {
      const photoId = getPhotoRecordId(meta);
      await downloadOriginalMedia({ photoId, url, filename: `${baseName}${mediaFileExtension(url, isVideoMeta(meta) ? '' : '.jpg')}`, forceOriginal: options.forceOriginal });
      return { rendered: false };
    }

    let objectUrl = '';
    try {
      const photoId = getPhotoRecordId(meta);
      const renderedBlob = await fetchRenderedPhotoBlob(photoId, adjustments, {
        variant: 'original',
        maxSize: 4096,
        format: 'jpeg',
        quality: 96
      });
      if (renderedBlob) {
        downloadBlob(renderedBlob, `${baseName}.jpg`);
        return { rendered: true };
      }

      const sourceBlob = await fetchDownloadPixelSource(photoId);
      const renderSrc = sourceBlob ? URL.createObjectURL(sourceBlob) : url;
      objectUrl = sourceBlob ? renderSrc : '';
      const canvas = document.createElement('canvas');
      await renderPhotoAdjustmentsToCanvas(canvas, renderSrc, adjustments, { maxSize: 4096 });
      const blob = await canvasToBlob(canvas, 'image/jpeg', 0.94);
      downloadBlob(blob, `${baseName}.jpg`);
      return { rendered: true };
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  }, [
  buildDownloadBaseName,
  canvasToBlob,
  fetchDownloadPixelSource,
  fetchRenderedPhotoBlob,
  getDownloadAdjustmentForMeta,
  images]
  );

  const downloadCurrentPhoto = React.useCallback(async () => {
    const idx = viewerIndex;
    const meta = photoMetas && photoMetas[idx] || {};
    const url = meta.originalSrc || meta.url || meta.thumbSrc || images[idx];
    if (!url) return Toast.warning('无法获取媒体资源');
    try {
      const result = await downloadRenderedPhoto(meta, idx, {
        adjustments: viewerToneVisible ? viewerToneDraft : undefined,
        forceOriginal: viewerToneVisible ? viewerToneComparing || viewerToneHoldingOriginal : viewerShowOriginal,
      });
      Toast.success(currentViewerIsVideo ? '已开始下载视频' : result.rendered ? '已下载调色后的照片' : '已开始下载原图');
    } catch (err) {
      console.error('downloadCurrentPhoto error', err);
      Toast.error(err?.message || '下载失败');
    }
  }, [viewerIndex, photoMetas, images, downloadRenderedPhoto, currentViewerIsVideo,
    viewerToneVisible, viewerToneDraft, viewerToneComparing, viewerToneHoldingOriginal, viewerShowOriginal]);

  const downloadSelectedIndividually = React.useCallback(async () => {
    const idxs = selectedIndexes;
    if (!idxs.length) return Toast.warning('未选择照片');
    let prepared = 0;
    let rendered = 0;
    let failed = 0;
    if (idxs.length > 1) Toast.info('正在准备下载照片');

    for (const i of idxs) {
      const meta = photoMetas && photoMetas[i] || {};
      const url = meta.originalSrc || meta.url || meta.thumbSrc || images[i];
      if (!url) continue;
      try {
        const result = await downloadRenderedPhoto(meta, i);
        if (result.rendered) rendered += 1;
        prepared += 1;
      } catch (e) {
        console.error('downloadSelectedIndividually item failed', e);
        failed += 1;
      }
      if (prepared + failed < idxs.length) {
        await new Promise((resolve) => setTimeout(resolve, 90));
      }
    }

    if (prepared > 0) {
      if (failed > 0) {
        Toast.warning(`已下载 ${prepared}/${idxs.length} 张，${failed} 张失败`);
      } else {
        Toast.success(rendered > 0 ? `已开始下载 ${prepared} 张（${rendered} 张已烘焙调色）` : `已开始下载 ${prepared} 张`);
      }
      if (prepared > 1) {
        Toast.info('若浏览器仅下载 1 张，请在浏览器设置里允许该站点“多文件下载”');
      }
    } else {
      Toast.error('下载失败');
    }
  }, [selectedIndexes, photoMetas, images, downloadRenderedPhoto]);




  const packDownloadSelected = React.useCallback(() => {
    const count = selectedIndexes.length;
    if (!count) return Toast.warning('未选择照片或视频');
    if (count > 1) {
      const batchVideoDownload = getBatchVideoDownload();
      if (batchVideoDownload.isRunning()) return Toast.info('已有下载任务，请先查看下载进度');
      const ids = selectedIndexes.map((i) => getPhotoRecordId(photoMetas[i]));
      if (ids.some((id) => !id)) return Toast.error('无法获取媒体信息，请刷新相册后重试');
      const videosOnly = selectedIndexes.every((i) => isVideoMeta(photoMetas?.[i]));
      void batchVideoDownload.start(ids, { mediaKind: videosOnly ? 'video' : 'mixed', forceZip: !videosOnly });
      return;
    }
    Modal.confirm({
      title: '确认直接下载',
      content: '将直接下载当前选中的照片或视频。',
      okText: '开始下载',
      cancelText: '取消',
      onOk: () => {
        downloadSelectedIndividually();
      }
    });
  }, [selectedIndexes, downloadSelectedIndividually, photoMetas]);

  const resolvedProject = project || initialProject;

  const title = resolvedProject?.title ?? resolvedProject?.projectName ?? resolvedProject?.name ?? '未命名项目';
  const subtitle = resolvedProject?.subtitle ?? resolvedProject?.tagline ?? resolvedProject?.category ?? '';
  const description = resolvedProject?.description ?? resolvedProject?.intro ?? resolvedProject?.description ?? '';
  const shareLineage = Array.isArray(resolvedProject?.meta?.shareLineage) ? resolvedProject.meta.shareLineage : [];
  const latestShare = shareLineage[shareLineage.length - 1];
  const originLabel = [latestShare?.organizationName, latestShare?.unitName].filter(Boolean).join(' / ');
  const tags = React.useMemo(() => readAlbumTags(resolvedProject), [resolvedProject]);

  const aiSelectionStats = React.useMemo(() => {
    const stats = { recommended: 0, medium: 0, rejected: 0, total: 0 };
    (photoMetas || []).forEach((meta) => {
      const photoId = getPhotoRecordId(meta);
      if (!photoId) return;
      const label = photoAILabelMap[photoId];
      if (!isVideoMeta(meta) && label) stats[label]++;
    });
    stats.total = stats.recommended + stats.medium + stats.rejected;
    return stats;
  }, [photoMetas, photoAILabelMap]);

  const toggleAILabels = React.useCallback(() => {
    const nextVisible = !showAILabels;
    setShowAILabels(nextVisible);
    if (!nextVisible) return;
    if (!aiSelectionStats.total) {
      Toast.info('当前相册暂无 AI 选片结果，照片分析完成后会显示推荐/不推荐标记');
      return;
    }
    Toast.info(`AI 选片：推荐 ${aiSelectionStats.recommended} 张，中等 ${aiSelectionStats.medium} 张，不推荐 ${aiSelectionStats.rejected} 张`);
  }, [showAILabels, aiSelectionStats]);

  // compute display dates: start (event) and created
  const startRaw = resolvedProject?.eventDate ?? resolvedProject?.startDate ?? resolvedProject?.date ?? resolvedProject?.shootDate ?? null;
  const createdRaw = resolvedProject?.createdAt ?? resolvedProject?.created_at ?? null;
  const updatedRaw = resolvedProject?.updatedAt ?? resolvedProject?.updated_at ?? resolvedProject?.modifiedAt ?? resolvedProject?.modified_at ?? null;
  const date = resolvedProject?.date ?? resolvedProject?.shootDate ?? resolvedProject?.updatedAt ?? resolvedProject?.createdAt ?? '';

  const formatToMinute = (val) => {
    if (!val && val !== 0) return null;
    try {
      const dt = typeof val === 'string' || typeof val === 'number' ? new Date(val) : val instanceof Date ? val : new Date(String(val));
      if (isNaN(dt.getTime())) return null;
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      const hh = String(dt.getHours()).padStart(2, '0');
      const mm = String(dt.getMinutes()).padStart(2, '0');
      return `${y}-${m}-${d} ${hh}:${mm}`;
    } catch (e) {
      return null;
    }
  };

  const startText = eventDateKey(startRaw);
  const createdText = formatToMinute(createdRaw);
  const updatedText = formatToMinute(updatedRaw);
  const count = resolvedProject?.photoCount ?? resolvedProject?.count ?? images.length;
  const coverSrc = resolvedProject?.coverSrc ||
  resolvedProject?.coverThumbUrl ||
  resolvedProject?.coverUrl ||
  resolvedProject?.cover ||
  photoMetas?.[0]?.thumbSrc ||
  photoMetas?.[0]?.thumbUrl ||
  photoMetas?.[0]?.thumbnail ||
  photoMetas?.[0]?.url ||
  images?.[0] ||
  '';
  const masonryColumns = React.useMemo(() => {
    const w = galleryWidth || 0;
    if (!w) return 3;
    if (w <= 768) return 3;
    // Force desktop to at least 4 columns so it won't fall back to 3 too early.
    if (w <= 1200) return 4;
    return Math.max(4, Math.floor((w + 12) / (240 + 12)));
  }, [galleryWidth]);

  const mediaStats = React.useMemo(() => {
    let video = 0;
    let image = 0;
    (images || []).forEach((src, idx) => {
      if (!src) return;
      const meta = photoMetas?.[idx] || {};
      if (onlyOwnUploads && !isPhotoUploadedBy(meta, currentUser?.id)) return;
      if (isVideoMeta(meta)) video += 1;else
      image += 1;
    });
    return { image, video, total: image + video };
  }, [photoMetas, images, onlyOwnUploads, currentUser?.id]);
  const ownUploadCount = React.useMemo(() => (photoMetas || []).filter((meta) => isPhotoUploadedBy(meta, currentUser?.id)).length,
  [photoMetas, currentUser?.id]);

  const galleryFilterKey = JSON.stringify([projectId, searchKeyword, mediaFilter, onlyOwnUploads]);
  const galleryFilterRef = React.useRef({ entryKey: route.entry.key, filter: galleryFilterKey });
  React.useEffect(() => {
    // 返回恢复的条目保留已加载的张数；仅同一个条目内改筛选才回退到初始批次。
    if (galleryFilterRef.current.entryKey === route.entry.key && galleryFilterRef.current.filter !== galleryFilterKey) {
      setGalleryRenderLimit(GALLERY_INITIAL_RENDER_LIMIT);
    }
    galleryFilterRef.current = { entryKey: route.entry.key, filter: galleryFilterKey };
  }, [route.entry.key, galleryFilterKey, setGalleryRenderLimit]);

  const visiblePhotoCount = Math.min(mediaFilteredIndexes.length, Math.max(GALLERY_INITIAL_RENDER_LIMIT, galleryRenderLimit));
  const visiblePhotoItems = React.useMemo(
    () => mediaFilteredIndexes.
    slice(0, visiblePhotoCount).
    map((idx) => ({ src: images[idx], idx })).
    filter((item) => !!item.src),
    [mediaFilteredIndexes, visiblePhotoCount, images]
  );
  const hasMoreGalleryPhotos = visiblePhotoCount < mediaFilteredIndexes.length;
  const searchKeywordTrimmed = String(searchKeyword || '').trim();
  React.useEffect(() => {
    if (!focusPhotoId || loading || error || String(project?.id || '') !== String(projectId)) return undefined;
    if (viewerVisible || initialOpenPhotoId) {
      photoFocusControllerRef.current?.cleanup();
      photoFocusControllerRef.current = null;
      return undefined;
    }
    if (photoFocusControllerRef.current) return undefined;
    if (mediaFilter !== 'all' || onlyOwnUploads || searchKeywordTrimmed) {
      setMediaFilter('all');setOnlyOwnUploads(false);setSearchKeyword('');
      return undefined;
    }
    const finish = () => {
      consumePhotoFocusIntent(projectId, focusPhotoId);
      setFocusPhotoId((previous) => previous === focusPhotoId ? null : previous);
    };
    const position = mediaFilteredIndexes.findIndex((index) => String(getPhotoRecordId(photoMetas?.[index]) || '') === focusPhotoId);
    if (position < 0) {
      Toast.warning('这张照片不在当前可见相册中');
      finish();
      return undefined;
    }
    if (position >= visiblePhotoCount) {
      setGalleryRenderLimit((previous) => Math.max(previous, position + 1));
      return undefined;
    }
    if (!galleryPrepared || !galleryRef.current) return undefined;
    photoFocusControllerRef.current = { cleanup: focusPhotoCard(galleryRef.current, focusPhotoId, finish, setHighlightedPhotoId) };
    return undefined;
  }, [focusPhotoId, loading, error, project, projectId, viewerVisible, initialOpenPhotoId, mediaFilter, onlyOwnUploads,
  searchKeywordTrimmed, mediaFilteredIndexes, visiblePhotoCount, galleryPrepared, photoMetas,
  setGalleryRenderLimit, setMediaFilter, setOnlyOwnUploads]);
  const useTimelineGallery = Boolean(uploadTimelineEnabled && uploadTimelineSections.length && !searchKeywordTrimmed);
  const timelineGalleryGroups = React.useMemo(() => {
    if (!useTimelineGallery) return [];
    const normalizeDomIdPart = (value) => String(value || '').
    replace(/[^a-zA-Z0-9_-]+/g, '-').
    replace(/^-+|-+$/g, '').
    slice(0, 40);
    const groups = uploadTimelineSections.map((section, sectionIndex) => ({
      ...section,
      domId: `timeline-section-${projectId}-${sectionIndex}-${normalizeDomIdPart(section.id || section.key || section.name || sectionIndex)}`,
      items: []
    }));
    const byId = new Map(groups.filter((section) => section.id).map((section) => [String(section.id), section]));
    const uncategorized = {
      id: '',
      key: '__uncategorized__',
      domId: `timeline-section-${projectId}-uncategorized`,
      name: '未归类',
      sectionTime: '',
      sortOrder: 999999,
      items: []
    };
    visiblePhotoItems.forEach(({ src, idx }) => {
      const meta = photoMetas?.[idx] || {};
      const sectionId = getPhotoTimelineSectionId(meta);
      const target = sectionId ? byId.get(String(sectionId)) : null;
      (target || uncategorized).items.push({ src, idx });
    });
    return [
    // 空环节保留占位：移空不消失，避免"环节被删了"的错觉
    ...groups,
    ...(uncategorized.items.length ? [uncategorized] : [])];

  }, [useTimelineGallery, uploadTimelineSections, visiblePhotoItems, photoMetas, projectId]);

  React.useEffect(() => {
    let raf = 0;
    let attempts = 0;
    const measure = () => {
      const el = railRef.current;
      if (!el) {
        // nav 可能晚于分组数据挂载（等 galleryPrepared），rAF 重试直到出现
        if (attempts < 30) {attempts += 1;raf = requestAnimationFrame(measure);}
        return;
      }
      setRailOverflow(el.scrollWidth > el.clientWidth + 4 || el.scrollHeight > el.clientHeight + 4);
      const spans = el.querySelectorAll('.detail-timeline-rail-text span');
      let truncated = false;
      spans.forEach((sp) => {if (sp.scrollWidth > sp.clientWidth + 1) truncated = true;});
      setRailNameTruncated(truncated);
    };
    measure();
    window.addEventListener('resize', measure);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => measure()) : null;
    if (ro && railRef.current) ro.observe(railRef.current);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', measure);
      if (ro) ro.disconnect();
    };
  }, [timelineGalleryGroups, railExpanded, railWide, useTimelineGallery]);

  React.useEffect(() => {
    if (!projectId || !useTimelineGallery) return;
    const key = String(projectId);
    if (timelineDefaultModeProjectRef.current === key) return;
    timelineDefaultModeProjectRef.current = key;
    if (controlledGalleryMode) {
      if (controlledGalleryMode !== 'grid' && onGalleryModeChange) onGalleryModeChange('grid');
      return;
    }
    setInternalGalleryMode('grid');
  }, [controlledGalleryMode, onGalleryModeChange, projectId, useTimelineGallery]);
  const detailSearchVisible = Boolean(searchOpen || searching || searchError || searchKeywordTrimmed);
  const mediaFilterLabel = mediaFilter === 'video' ? '视频' : mediaFilter === 'image' ? '照片' : '全部';
  const compactCountText = onlyOwnUploads ?
  `我上传的${mediaFilter === 'all' ? '照片和视频' : mediaFilterLabel} ${mediaFilteredIndexes.length} 项，已显示 ${visiblePhotoCount}` :
  mediaFilter === 'all' ?
  hasMoreGalleryPhotos ? `${count} 张，已显示 ${visiblePhotoCount}` : `${count} 张照片` :
  `${mediaFilterLabel} ${mediaFilteredIndexes.length} 个，已显示 ${visiblePhotoCount}`;
  const mediaFilterOptions = React.useMemo(() => [
  { key: 'all', label: '全部', count: mediaStats.total },
  { key: 'image', label: '只看照片', count: mediaStats.image },
  { key: 'video', label: '只看视频', count: mediaStats.video }],
  [mediaStats]);
  React.useEffect(() => {
    if (typeof onProjectHeaderChange !== 'function') return;
    onProjectHeaderChange({
      id: projectId,
      title,
      subtitle,
      description,
      originLabel,
      count,
      createdText,
      updatedText,
      tags,
      coverSrc: coverSrc ? resolveAssetUrl(coverSrc) : ''
    });
  }, [onProjectHeaderChange, projectId, title, subtitle, description, originLabel, count, createdText, updatedText, tags, coverSrc]);
  React.useEffect(() => () => {
    if (typeof onProjectHeaderChange === 'function') onProjectHeaderChange(null);
  }, [onProjectHeaderChange]);
  const loadMoreGalleryPhotos = React.useCallback(() => {
    setGalleryRenderLimit((prev) => Math.min(
      mediaFilteredIndexes.length,
      Math.max(GALLERY_INITIAL_RENDER_LIMIT, prev + GALLERY_RENDER_BATCH_SIZE)
    ));
  }, [mediaFilteredIndexes.length, setGalleryRenderLimit]);

  const isGalleryPreparing = !loading && !error && visiblePhotoItems.length > 0 && !galleryPrepared;

  const renderTimelineGroupItems = (group) => {
    const items = Array.isArray(group?.items) ? group.items : [];
    if (galleryMode === 'masonry') {
      const cols = Math.max(1, masonryColumns);
      const buckets = Array.from({ length: cols }, () => ({ h: 0, items: [] }));
      items.forEach((item) => {
        const ratio = imageRatios[item.src] || 1.5;
        const estHeight = 1 / Math.max(0.2, ratio);
        let minCol = 0;
        for (let i = 1; i < buckets.length; i += 1) {
          if (buckets[i].h < buckets[minCol].h) minCol = i;
        }
        buckets[minCol].items.push(item);
        buckets[minCol].h += estHeight;
      });
      return (
        <div className="detail-masonry-columns detail-timeline-masonry" style={{ '--masonry-cols': buckets.length }}>
          {buckets.map((bucket, colIdx) =>
          <div className="detail-masonry-column" key={`${group.key}-col-${colIdx}`}>
              {bucket.items.map(({ src, idx }) => renderPhotoItem(src, idx))}
            </div>
          )}
        </div>);

    }
    return (
      <div className="detail-timeline-grid">
        {items.map(({ src, idx }) => renderPhotoItem(src, idx))}
      </div>);

  };

  const handleImageLoad = React.useCallback((src, event) => {
    const { naturalWidth, naturalHeight } = event.target;
    if (!naturalWidth || !naturalHeight) return;
    setImageRatios((prev) => {
      if (prev[src]) return prev;
      const nextRatio = naturalWidth / naturalHeight;
      ratioCacheRef.current[src] = nextRatio;
      return { ...prev, [src]: nextRatio };
    });
  }, []);

  React.useEffect(() => {
    const list = Array.isArray(visiblePhotoItems) ? visiblePhotoItems.filter((item) => item && item.src) : [];
    if (!list.length) {
      setGalleryPrepared(true);
      return undefined;
    }

    const readMetaRatio = (meta) => {
      if (!meta || typeof meta !== 'object') return null;
      const width = Number(
        meta.width ??
        meta.w ??
        meta.imageWidth ??
        meta.naturalWidth ??
        meta.pixelWidth
      );
      const height = Number(
        meta.height ??
        meta.h ??
        meta.imageHeight ??
        meta.naturalHeight ??
        meta.pixelHeight
      );
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return null;
      }
      return width / height;
    };

    const nextRatios = {};

    list.forEach(({ src, idx }) => {
      const cachedRatio = imageRatios[src] || ratioCacheRef.current[src] || readMetaRatio(photoMetas?.[idx]);
      if (cachedRatio && Number.isFinite(cachedRatio) && cachedRatio > 0) {
        nextRatios[src] = cachedRatio;
        ratioCacheRef.current[src] = cachedRatio;
      }
    });

    if (Object.keys(nextRatios).length) {
      setImageRatios((prev) => {
        let changed = false;
        const merged = { ...prev };
        Object.keys(nextRatios).forEach((src) => {
          const ratio = nextRatios[src];
          if (!ratio || !Number.isFinite(ratio) || ratio <= 0) return;
          if (merged[src] !== ratio) {
            merged[src] = ratio;
            changed = true;
          }
        });
        return changed ? merged : prev;
      });
    }

    setGalleryPrepared(true);
    return undefined;
  }, [visiblePhotoItems, photoMetas, imageRatios]);

  React.useEffect(() => {
    if (!galleryPrepared || !hasMoreGalleryPhotos) return undefined;
    const target = galleryMoreRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        loadMoreGalleryPhotos();
      }
    }, { rootMargin: '700px 0px 900px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [galleryPrepared, hasMoreGalleryPhotos, loadMoreGalleryPhotos]);

  React.useEffect(() => {
    setDetailImageReadyMap((prev) => {
      const next = {};
      (images || []).forEach((src, idx) => {
        const key = `${idx}|${src}`;
        if (prev[key]) next[key] = true;
      });
      return next;
    });
  }, [images]);

  React.useEffect(() => {
    if (!galleryRef.current) return undefined;
    const update = () => {
      if (!galleryRef.current) return;
      setGalleryWidth(Math.floor(galleryRef.current.clientWidth));
    };
    update();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (ro) ro.observe(galleryRef.current);
    window.addEventListener('resize', update);
    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);

  // While dragging project photos, keep copy cursor globally and avoid forbidden icon.
  React.useEffect(() => {
    const onDrop = event => {
      if (hasDragType(event.dataTransfer, PHOTO_DRAG_TYPE)) event.preventDefault();
    };
    const onDragOver = event => {
      if (!hasDragType(event.dataTransfer, PHOTO_DRAG_TYPE)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  // reset viewer original flag when opening viewer or switching slides
  React.useEffect(() => {
    if (viewerVisible) setViewerShowOriginal(false);
  }, [viewerVisible, viewerIndex]);

  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    document.body.classList.toggle('mamage-viewer-open', viewerVisible);
    return () => document.body.classList.remove('mamage-viewer-open');
  }, [viewerVisible]);

  const getViewerTargetSrc = React.useCallback((index, showOriginal = false) => {
    const meta = photoMetas?.[index] || {};
    const photoId = getPhotoRecordId(meta);
    if (isVideoMeta(meta)) {
      // 优先 web 转码产物；仍在转码中的新上传不回退（由占位 UI 呈现），
      // 存量视频无 playback 时回退原始文件，保持可播。
      const playback = getVideoPlaybackCandidate(meta);
      const directVariant = playback ? 'playback' : 'original';
      const directUrl = photoId ? directMediaUrlMap[`${photoId}:${directVariant}`] : '';
      if (directUrl) return directUrl;
      if (playback) return playback;
      if (getVideoUploadState(meta)) return '';
      return meta.originalSrc || meta.url || '';
    }
    const variant = showOriginal ? 'original' : 'thumb';
    const directUrl = photoId ? directMediaUrlMap[`${photoId}:${variant}`] : '';
    if (directUrl) return directUrl;
    if (showOriginal) return meta.originalSrc || meta.url || meta.thumbSrc || images[index] || '';
    return meta.thumbSrc || images[index] || meta.originalSrc || meta.url || '';
  }, [photoMetas, images, directMediaUrlMap]);

  const currentViewerMeta = React.useMemo(() => photoMetas?.[viewerIndex] || null, [photoMetas, viewerIndex]);
  const currentViewerPhotoId = React.useMemo(() => getPhotoRecordId(currentViewerMeta), [currentViewerMeta]);
  React.useLayoutEffect(() => {
    if (!viewerVisible || !currentViewerPhotoId) return;
    const controller = new AbortController();
    activeFaceRead.current = controller;
    return () => { controller.abort(); activeFaceRead.current = null; };
  }, [viewerVisible, currentViewerPhotoId, projectId]);
  const currentViewerVideoAnalysis = React.useMemo(() => {
    if (!currentViewerIsVideo || !currentViewerPhotoId) return null;
    return viewerVideoAnalysisMap[currentViewerPhotoId] || getVideoSemanticAnalysis(currentViewerMeta);
  }, [currentViewerIsVideo, currentViewerPhotoId, currentViewerMeta, viewerVideoAnalysisMap]);
  const currentViewerVideoAnalysisLoading = Boolean(
    currentViewerPhotoId && viewerVideoAnalysisLoadingMap[currentViewerPhotoId] && !currentViewerVideoAnalysis
  );

  React.useEffect(() => {
    setViewerVideoAnalysisExpanded(false);
  }, [currentViewerPhotoId, viewerVisible]);

  const videoNeedsTranscript = !currentViewerVideoAnalysis || !isVideoTranscriptFinal(currentViewerVideoAnalysis);
  React.useEffect(() => {
    if (readOnly || !viewerVisible || !currentViewerIsVideo || !currentViewerPhotoId || !videoNeedsTranscript) return;
    scheduleVideoSemanticPolling(currentViewerPhotoId);
    return () => photoPolling.cancel('transcript', currentViewerPhotoId);
  }, [readOnly, viewerVisible, currentViewerIsVideo, currentViewerPhotoId, videoNeedsTranscript, photoPolling, scheduleVideoSemanticPolling]);

  const seekViewerVideo = React.useCallback(seconds => {
    const video = viewerVideoRef.current;
    if (!video) return;
    const target = Math.max(0, Number(seconds) || 0);
    pendingVideoSeek.current = { video, photoId: currentViewerPhotoId, target };
    if (seekMediaTime(video, target)) pendingVideoSeek.current = null;
    video.play()?.catch(() => {});
  }, [currentViewerPhotoId]);
  // 校园网 HTTP 入口拿到的是对象存储的短时签名 URL：视频播放和查看原图不再绕行 Mac mini。
  // 公网 HTTPS / 非白名单入口会无感回退到原有的受鉴权媒体代理。
  React.useEffect(() => {
    if (!viewerVisible || !currentViewerPhotoId) return undefined;
    const meta = photoMetas?.[viewerIndex] || {};
    const variant = currentViewerIsVideo ?
    getVideoPlaybackCandidate(meta) ? 'playback' : 'original' :
    viewerShowOriginal ? 'original' : 'thumb';
    const mapKey = `${currentViewerPhotoId}:${variant}`;
    if (directMediaUrlMap[mapKey] || directMediaRequestRef.current[mapKey]) return undefined;

    let disposed = false;
    directMediaRequestRef.current[mapKey] = true;
    getDirectMediaUrl(currentViewerPhotoId, variant).
    then((url) => {
      if (!disposed && url) {
        setDirectMediaUrlMap((previous) => ({ ...(previous || {}), [mapKey]: url }));
      }
    }).
    catch(() => {


      // 直连仅是加速层，代理链路始终是可靠回退。
    }).finally(() => {delete directMediaRequestRef.current[mapKey];
      });
    return () => {disposed = true;};
  }, [
  currentViewerIsVideo,
  currentViewerPhotoId,
  directMediaUrlMap,
  photoMetas,
  viewerIndex,
  viewerShowOriginal,
  viewerVisible]
  );

  const currentViewerFaces = React.useMemo(() => currentViewerPhotoId ? viewerFaceMap[currentViewerPhotoId] || [] : [], [currentViewerPhotoId, viewerFaceMap]);
  const currentViewerFaceError = currentViewerPhotoId ? viewerFaceErrorMap[currentViewerPhotoId] || '' : '';
  const getAdjustmentForPhoto = React.useCallback((meta) => {
    const photoId = getPhotoRecordId(meta);
    return normalizePhotoAdjustments(photoId && photoAdjustmentsMap[photoId] || meta?.adjustments || DEFAULT_PHOTO_ADJUSTMENTS);
  }, [photoAdjustmentsMap]);
  const currentViewerAdjustment = React.useMemo(() => getAdjustmentForPhoto(photoMetas?.[viewerIndex]), [getAdjustmentForPhoto, photoMetas, viewerIndex]);

  const handleViewerImageLoad = React.useCallback((photoId, e, evidence) => {
    if (!photoId || !e?.target) return;
    const seek = pendingVideoSeek.current;
    if (seek && seek.video === e.target && seek.photoId === photoId) {
      pendingVideoSeek.current = null;
      seekMediaTime(e.target, seek.target);
    } else if (evidence) seekToTranscriptEvidence(e.target, evidence);
    const width = toFiniteNumber(e.target.videoWidth || e.target.naturalWidth);
    const height = toFiniteNumber(e.target.videoHeight || e.target.naturalHeight);
    if (!width || !height) return;
    setViewerImageNaturalMap((prev) => {
      const old = prev[photoId];
      if (old && old.width === width && old.height === height) return prev;
      return { ...(prev || {}), [photoId]: { width, height } };
    });
  }, []);

  React.useEffect(() => {
    setViewerToneVisible(false);
    setViewerToneComparison('adjusted');
    setViewerToneHoldingOriginal(false);
    setViewerToneError('');
    setViewerToneAnalysis(null);
    setViewerToneHistory({ past: [], future: [] });
    setViewerToneMode('tone');
    setViewerToneSourceSize(null);
    setViewerToneBaseRevision(null);
    setViewerToneAspect(undefined);
    toneGestureRef.current = false;
  }, [currentViewerPhotoId]);

  const receiveToneAnalysis = React.useCallback((result) => {
    setViewerToneAnalysis(result);
    setViewerToneAnalyzing(false);
    setViewerToneError('');
  }, []);

  const receiveToneError = React.useCallback((message) => {
    setViewerToneError(message);
    setViewerToneAnalyzing(false);
  }, []);

  const patchPhotoAdjustmentState = React.useCallback((photoId, adjustments, data = {}) => {
    if (!photoId) return;
    const normalized = normalizePhotoAdjustments(adjustments);
    const versioned = (url) => url ? `${url}${url.includes('?') ? '&' : '?'}edit=${encodeURIComponent(data.editRevision || '')}` : url;
    data = { ...data, url: versioned(data.url), thumbUrl: versioned(data.thumbUrl) };
    setPhotoAdjustmentsMap((prev) => ({ ...(prev || {}), [photoId]: normalized }));
    setPhotoMetas((prev) => Array.isArray(prev) ?
    prev.map((meta) => String(getPhotoRecordId(meta) || '') === String(photoId) ? { ...(meta || {}), ...data, adjustments: normalized,
      thumbSrc: data.thumbUrl || meta.thumbSrc, originalSrc: data.url || meta.originalSrc } : meta) :
    prev);
    setDirectMediaUrlMap((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) => !key.startsWith(`${photoId}:`))));
    clearDirectMediaUrlCache();
    if (data.thumbUrl) setImages((previous) => previous.map((url, index) => String(getPhotoRecordId(photoMetas?.[index])) === String(photoId) ? data.thumbUrl : url));
  }, [photoMetas]);

  const activeTonePhotoRef = React.useRef(currentViewerPhotoId);
  activeTonePhotoRef.current = currentViewerPhotoId;
  const toneDirty = !(isDefaultPhotoAdjustments(viewerToneDraft) && isDefaultPhotoAdjustments(currentViewerAdjustment)) &&
  getToneAdjustmentKey(viewerToneDraft) !== getToneAdjustmentKey(currentViewerAdjustment);

  const openToneEditor = React.useCallback(async () => {
    if (viewerToneSaving || viewerToneLoading || !canEditItem(photoMetas?.[viewerIndex])) return;
    if (!currentViewerPhotoId) return Toast.warning('无法获取照片 ID');
    if (!viewerToneVisible) {
      setViewerToneLoading(true);
      try {
        const data = await getPhotoById(currentViewerPhotoId);
        if (activeTonePhotoRef.current !== currentViewerPhotoId) return;
        if (!data.editRevision) throw new Error('服务器尚未支持原画质编辑保存');
        const saved = normalizePhotoAdjustments(data.adjustments);
        patchPhotoAdjustmentState(currentViewerPhotoId, saved, data);
        setViewerToneDraft(saved);
        setViewerToneBaseRevision(data.editRevision);
      } catch (error) {Toast.error(error.message || '无法读取编辑信息');return;} finally
      {setViewerToneLoading(false);}
      setViewerToneComparison('adjusted');
      setViewerToneMode('tone');
      setViewerToneSourceSize(null);
      setViewerToneHistory({ past: [], future: [] });
      setViewerToneHoldingOriginal(false);
      setViewerToneAnalyzing(true);
      setViewerToneError('');
    }
    setViewerToneVisible((prev) => !prev);
  }, [currentViewerPhotoId, canEditItem, photoMetas, viewerIndex, viewerToneVisible, viewerToneSaving, viewerToneLoading, patchPhotoAdjustmentState]);

  const recordToneHistory = React.useCallback(() => {
    if (toneGestureRef.current?.recorded) return;
    if (toneGestureRef.current) toneGestureRef.current.recorded = true;
    setViewerToneHistory((previous) => ({ past: [...previous.past, viewerToneDraft].slice(-10), future: [] }));
  }, [viewerToneDraft]);

  const beginToneGesture = React.useCallback(() => {
    if (!toneGestureRef.current) toneGestureRef.current = { recorded: false };
  }, []);

  const commitToneDraft = React.useCallback((input, record = true) => {
    const next = buildPhotoAdjustments(input, input.source || 'manual');
    if (getToneAdjustmentKey(next) === getToneAdjustmentKey(viewerToneDraft)) return;
    if (record) recordToneHistory();
    setViewerToneComparison((mode) => mode === 'original' ? 'adjusted' : mode);
    setViewerToneHoldingOriginal(false);
    if (getToneAdjustmentKey({ ...next, rotation: 0, crop: null }) !== getToneAdjustmentKey({ ...viewerToneDraft, rotation: 0, crop: null })) setViewerToneAnalyzing(true);
    toneDraftsRef.current.set(String(currentViewerPhotoId), next);
    setViewerToneDraft(next);
  }, [currentViewerPhotoId, recordToneHistory, viewerToneDraft]);

  const updateToneDraft = React.useCallback((key, value) => {
    if (key === 'rotation' && viewerToneSourceSize) {
      const { width, height } = viewerToneSourceSize;
      const bounds = rotatedSize(width, height, Number(value));
      commitToneDraft({ ...viewerToneDraft, rotation: Number(value), crop: fitCropAspect(bounds.width, bounds.height,
        straightenedCrop(width, height, Number(value)), viewerToneAspect), source: 'manual' });
    } else commitToneDraft({ ...viewerToneDraft, [key]: key === 'crop' ? value : Number(value), source: 'manual' });
  }, [commitToneDraft, viewerToneDraft, viewerToneSourceSize, viewerToneAspect]);

  const setToneAspect = (aspect) => {
    setViewerToneAspect(aspect);
    if (!viewerToneSourceSize || !aspect) return;
    const { width, height } = viewerToneSourceSize;
    const bounds = rotatedSize(width, height, viewerToneDraft.rotation);
    updateToneDraft('crop', fitCropAspect(bounds.width, bounds.height, straightenedCrop(width, height, viewerToneDraft.rotation), aspect));
  };
  const toneOutputSize = viewerToneSourceSize ? (() => {
    const bounds = rotatedSize(viewerToneSourceSize.width, viewerToneSourceSize.height, viewerToneDraft.rotation);
    return cropPixels(bounds.width, bounds.height, viewerToneDraft.crop);
  })() : null;

  const undoViewerTone = () => {
    const previous = viewerToneHistory.past.at(-1);
    if (!previous) return;
    toneGestureRef.current = false;
    setViewerToneHistory({ past: viewerToneHistory.past.slice(0, -1), future: [viewerToneDraft, ...viewerToneHistory.future].slice(0, 10) });
    commitToneDraft(previous, false);
  };
  const redoViewerTone = () => {
    const next = viewerToneHistory.future[0];
    if (!next) return;
    toneGestureRef.current = false;
    setViewerToneHistory({ past: [...viewerToneHistory.past, viewerToneDraft].slice(-10), future: viewerToneHistory.future.slice(1) });
    commitToneDraft(next, false);
  };

  const autoTuneCurrentPhoto = () => {
    if (!viewerToneAnalysis?.autoAdjustments) return;
    commitToneDraft({ ...viewerToneDraft, ...Object.fromEntries(['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks'].
      map((key) => [key, viewerToneAnalysis.autoAdjustments[key]])), source: 'auto' });
  };

  const saveViewerTone = React.useCallback(async () => {
    if (!canEditItem(photoMetas?.[viewerIndex])) return Toast.warning('没有修改这张照片的权限');
    if (!currentViewerPhotoId) return Toast.warning('无法获取照片 ID');
    try {
      setViewerToneSaving(true);
      const adjustments = buildPhotoAdjustments(viewerToneDraft, viewerToneDraft.source);
      const data = await updatePhoto(currentViewerPhotoId, { adjustments, baseEditRevision: viewerToneBaseRevision });
      const saved = normalizePhotoAdjustments(data?.adjustments || adjustments);
      if (getToneAdjustmentKey(saved) !== getToneAdjustmentKey(adjustments)) throw new Error('服务器未完整保存调色参数，请检查版本');
      if (!isDefaultPhotoAdjustments(saved) && !saved.baked) throw new Error('服务器未生成编辑图片，请检查版本');
      patchPhotoAdjustmentState(currentViewerPhotoId, saved, data);
      toneDraftsRef.current.set(String(currentViewerPhotoId), saved);
      if (activeTonePhotoRef.current === currentViewerPhotoId) {setViewerToneDraft(saved);setViewerToneBaseRevision(data.editRevision);}
      Toast.success('编辑图片已保存');
    } catch (err) {
      console.error('saveViewerTone error', err);
      Toast.error(err?.body || err?.message || '保存调色参数失败');
    } finally {
      setViewerToneSaving(false);
    }
  }, [currentViewerPhotoId, patchPhotoAdjustmentState, viewerToneDraft, viewerToneBaseRevision, canEditItem, photoMetas, viewerIndex]);

  const resetViewerTone = () => commitToneDraft(DEFAULT_PHOTO_ADJUSTMENTS);

  const getViewerFaceBoxStyle = React.useCallback((face, photoId) => {
    return getFaceBoxStyle(face, photoId ? viewerImageNaturalMap?.[photoId] : null);
  }, [viewerImageNaturalMap]);

  const pickFacePersonHeroPhoto = React.useCallback((data) => {
    const related = Array.isArray(data?.relatedPhotos) ? data.relatedPhotos.filter(Boolean) : [];
    if (!related.length) return null;
    const sourceFacePhotoId = String(data?.sourceFace?.photoId || data?.sourceFace?.raw?.photoId || '').trim();
    if (sourceFacePhotoId) {
      const exact = related.find((p) => String(p?.photoId || p?.id || '').trim() === sourceFacePhotoId);
      if (exact) return exact;
    }
    const idx = Math.floor(Math.random() * related.length);
    return related[idx] || related[0] || null;
  }, []);

  const getFaceHeroImageStyle = React.useCallback((data, heroPhoto) => {
    const base = { width: '100%', height: '100%', objectFit: 'cover' };
    if (!data || !heroPhoto) return base;
    const sourceFace = data.sourceFace || null;
    if (!sourceFace) return base;
    const sourceFacePhotoId = String(sourceFace.photoId || sourceFace.raw?.photoId || '').trim();
    const heroPhotoId = String(heroPhoto.photoId || heroPhoto.id || '').trim();
    if (!sourceFacePhotoId || !heroPhotoId || sourceFacePhotoId !== heroPhotoId) return base;

    let left = toFiniteNumber(sourceFace.left);
    let top = toFiniteNumber(sourceFace.top);
    let width = toFiniteNumber(sourceFace.width);
    let height = toFiniteNumber(sourceFace.height);
    if (left === null || top === null || width === null || height === null) return base;

    if (sourceFace.unit !== 'ratio') {
      const iw = toFiniteNumber(sourceFace.imageWidth);
      const ih = toFiniteNumber(sourceFace.imageHeight);
      if (iw && ih) {
        left /= iw;
        top /= ih;
        width /= iw;
        height /= ih;
      } else {
        return base;
      }
    }

    const cx = Math.max(0, Math.min(1, left + width / 2));
    const cy = Math.max(0, Math.min(1, top + height / 2));
    // Push horizontal framing slightly outward from center:
    // right-side faces move a bit more right, left-side faces a bit more left.
    const biasedCx = Math.max(0.04, Math.min(0.96, 0.5 + (cx - 0.5) * 1.18));
    const faceSize = Math.max(width, height);
    // Make avatar a face close-up: smaller face box => stronger zoom.
    const targetFaceSizeInAvatar = 0.62;
    const rawScale = faceSize > 0 ? targetFaceSizeInAvatar / faceSize : 1;
    const zoom = Math.max(1, Math.min(3.4, rawScale));
    return {
      ...base,
      objectPosition: `${(biasedCx * 100).toFixed(2)}% ${(cy * 100).toFixed(2)}%`,
      transformOrigin: `${(biasedCx * 100).toFixed(2)}% ${(cy * 100).toFixed(2)}%`,
      transform: `scale(${zoom.toFixed(3)})`
    };
  }, []);

  const resetFaceSplitState = React.useCallback(() => {
    faceSplitRequestRef.current?.abort();
    faceSplitRequestRef.current = null;
    setFaceSplitMode(null);
    setFaceSplitFaces([]);
    setFaceSplitTotal(0);
    setFaceSplitHasMore(false);
    setFaceSplitNextPage(2);
    setFaceSplitLoading(false);
    setFaceSplitLoadingMore(false);
    setFaceSplitSeedIds(new Set());
    setFaceSplitPreviewing(false);
    setFaceSplitPreview(null);
    setFaceSplitMoveIds(new Set());
    setFaceSplitNewName('');
    setFaceSplitSubmitting(false);
    setFaceSplitConfirming(false);
    setFaceSplitError('');
  }, []);

  const closeFacePersonModal = React.useCallback(() => {
    if (faceSplitSubmittingRef.current) return;
    facePersonRequestRef.current?.abort();
    facePersonRequestRef.current = null;
    facePersonPageRequestRef.current = null;
    setFacePersonPhotosLoading(false);
    setFacePersonPhotosError('');
    setFacePersonNameConflict(null);
    setFacePersonVisible(false);
    setFacePersonLoading(false);
    setFacePersonSaving(false);
    setFacePersonError('');
    setFacePersonEditName('');
    setFacePersonHeroPhoto(null);
    setFaceMergeVisible(false);
    resetFaceSplitState();
  }, [resetFaceSplitState]);

  const loadFacePersonAvatar = React.useCallback((data, controller) => {
    if (!data.avatarFaceId || data.avatarDataUrl || !controller) return;
    getFaceAvatar(data.avatarFaceId, { signal: controller.signal }).then((avatar) => {
      if (facePersonRequestRef.current !== controller || controller.signal.aborted || !avatar?.avatarDataUrl) return;
      setFacePersonData((previous) => previous ? { ...previous, avatarDataUrl: avatar.avatarDataUrl } : previous);
    }).catch(() => {});
  }, []);

  const openFacePersonModal = React.useCallback(async (face, savedProfile) => {
    if (!face) return;
    facePersonRequestRef.current?.abort();
    const controller = new AbortController();
    facePersonRequestRef.current = controller;
    facePersonPageRequestRef.current = null;
    const seedData = normalizeFacePerson({}, face);
    const sourcePhoto = photoMetas.find((meta) => String(getPhotoRecordId(meta)) === String(face.photoId));
    const seedHero = sourcePhoto ? normalizeRelatedFacePhotos([sourcePhoto])[0] : pickFacePersonHeroPhoto(seedData);
    setFacePersonError('');
    setFacePersonPhotosError('');
    setFacePersonNameConflict(null);
    setFacePersonPhotosLoading(false);
    setFacePersonLoading(false);
    setFaceMergeVisible(false);
    setFacePersonVisible(true);
    setFacePersonData(seedData);
    setFacePersonEditName(seedData.personName || '');
    setFacePersonHeroPhoto(seedHero);

    if (!face.faceId && !face.personId) return;

    setFacePersonLoading(true);
    try {
      const data = savedProfile || await getFacePersonInfo({
        faceId: face.faceId || undefined,
        personId: face.personId || undefined,
        projectId: projectId || undefined,
        signal: controller.signal
      });
      if (facePersonRequestRef.current !== controller || controller.signal.aborted) return;
      const normalized = normalizeFacePerson(data, face);
      setFacePersonData(normalized);
      setFacePersonEditName(normalized.personName || '');
      setFacePersonHeroPhoto(seedHero || pickFacePersonHeroPhoto(normalized));
      loadFacePersonAvatar(data, controller);
    } catch (err) {
      if (facePersonRequestRef.current !== controller || controller.signal.aborted) return;
      console.error('getFacePersonInfo failed', err);
      setFacePersonData({ ...seedData, readFailed: true });
      setFacePersonError(err?.status === 403 ? '暂无权限查看此人物' : '人物资料读取失败，请重试');
    } finally {
      if (facePersonRequestRef.current === controller) setFacePersonLoading(false);
    }
  }, [pickFacePersonHeroPhoto, projectId, photoMetas, loadFacePersonAvatar]);

  const loadMoreFacePersonPhotos = React.useCallback(async () => {
    const controller = facePersonRequestRef.current;
    if (!controller || facePersonPageRequestRef.current === controller || !facePersonData?.personId || !facePersonData.photoHasMore) return;
    facePersonPageRequestRef.current = controller;
    setFacePersonPhotosLoading(true);setFacePersonPhotosError('');
    try {
      const data = await getFacePersonPhotos({ personId: facePersonData.personId, page: facePersonData.photoPage + 1, signal: controller.signal });
      if (facePersonRequestRef.current !== controller || controller.signal.aborted) return;
      const photos = normalizeRelatedFacePhotos(data.photos || []);
      setFacePersonData((previous) => {
        if (!previous || previous.personId !== facePersonData.personId) return previous;
        const ids = new Set(previous.relatedPhotos.map((photo) => photo.id));
        return { ...previous, relatedPhotos: [...previous.relatedPhotos, ...photos.filter((photo) => {
            if (ids.has(photo.id)) return false;ids.add(photo.id);return true;
          })], photoTotal: Number(data.total) || 0, photoPage: Number(data.page), photoHasMore: Boolean(data.hasMore) };
      });
    } catch (err) {
      if (facePersonRequestRef.current === controller && !controller.signal.aborted) setFacePersonPhotosError(err?.message || '照片加载失败，请重试');
    } finally {
      if (facePersonPageRequestRef.current === controller) facePersonPageRequestRef.current = null;
      if (facePersonRequestRef.current === controller) setFacePersonPhotosLoading(false);
    }
  }, [facePersonData]);

  // ---- 系统认错人了？拆分流程 ----
  const readSplitPage = React.useCallback(async (page, controller) => {
    const loading = page === 1 ? setFaceSplitLoading : setFaceSplitLoadingMore;
    loading(true);
    setFaceSplitError('');
    try {
      const data = await getPersonFaces({ personId: facePersonData.personId, page, pageSize: 48, signal:controller.signal });
      if (controller.signal.aborted) return;
      const rows = Array.isArray(data?.faces) ? data.faces : [];
      setFaceSplitFaces(previous => {
        if (page === 1) return rows;
        const seen = new Set(previous.map(face => String(face.faceId)));
        return previous.concat(rows.filter(face => !seen.has(String(face.faceId))));
      });
      setFaceSplitTotal(Number(data?.total) || rows.length);
      setFaceSplitHasMore(Boolean(data?.hasMore));
      setFaceSplitNextPage(page + 1);
    } catch (err) {
      if (!controller.signal.aborted) setFaceSplitError(err?.userMessage || '人脸读取失败，请重试');
    } finally {
      if (!controller.signal.aborted) loading(false);
    }
  }, [facePersonData?.personId]);

  const startFaceSplit = React.useCallback(() => {
    if (!facePersonData?.personId) return;
    resetFaceSplitState();
    const controller = new AbortController();
    faceSplitRequestRef.current = controller;
    setFaceSplitMode('select');
    void readSplitPage(1, controller);
  }, [facePersonData?.personId, readSplitPage, resetFaceSplitState]);

  const loadMoreFaceSplitFaces = () => {
    if (faceSplitLoadingMore || faceSplitPreviewing || !faceSplitRequestRef.current) return;
    void readSplitPage(faceSplitNextPage, faceSplitRequestRef.current);
  };

  const toggleFaceSplitSeed = React.useCallback((faceId) => {
    const sid = String(faceId || '');
    if (!sid) return;
    setFaceSplitSeedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sid)) next.delete(sid);else
      next.add(sid);
      return next;
    });
  }, []);

  const runFaceSplitPreview = React.useCallback(async () => {
    if (!facePersonData?.personId || !faceSplitSeedIds.size) {
      Toast.warning('先勾选至少一张认错的脸');
      return;
    }
    const controller = faceSplitRequestRef.current;
    if (!controller || faceSplitLoadingMore || faceSplitPreviewing) return;
    setFaceSplitPreviewing(true);
    setFaceSplitError('');
    try {
      const data = await previewPersonSplit({
        personId: facePersonData.personId,
        seedFaceIds: Array.from(faceSplitSeedIds), signal:controller.signal
      });
      if (controller.signal.aborted) return;
      const preview = {
        stats: data?.stats || {},
        moveFaces: Array.isArray(data?.moveFaces) ? data.moveFaces : [],
        keepFaces: Array.isArray(data?.keepFaces) ? data.keepFaces : [],
        undecidedFaces: Array.isArray(data?.undecidedFaces) ? data.undecidedFaces : []
      };
      setFaceSplitPreview(preview);
      setFaceSplitMoveIds(new Set(preview.moveFaces.map((x) => String(x?.faceId || '')).filter(Boolean)));
      setFaceSplitMode('preview');
    } catch (err) {
      if (!controller.signal.aborted) setFaceSplitError(err?.userMessage || err?.message || '生成拆分预览失败');
    } finally {
      if (!controller.signal.aborted) setFaceSplitPreviewing(false);
    }
  }, [facePersonData, faceSplitSeedIds, faceSplitLoadingMore, faceSplitPreviewing]);

  const toggleFaceSplitMove = React.useCallback((faceId) => {
    const fid = String(faceId || '');
    if (!fid) return;
    setFaceSplitMoveIds((prev) => {
      const next = new Set(prev);
      if (next.has(fid)) next.delete(fid);else
      next.add(fid);
      return next;
    });
  }, []);

  const confirmFaceSplit = React.useCallback(async () => {
    if (faceSplitSubmittingRef.current || !facePersonData?.personId || !faceSplitMoveIds.size || !faceSplitPreview) return;
    const reviewedFaces = [...faceSplitPreview.moveFaces, ...faceSplitPreview.keepFaces];
    const allPreviewFaces = [...reviewedFaces, ...faceSplitPreview.undecidedFaces];
    const totalFaces = Number(faceSplitPreview.stats?.visibleTotal || faceSplitPreview.stats?.totalFaces)
      || new Set(allPreviewFaces.map(face => String(face.faceId))).size;
    if (faceSplitMoveIds.size >= totalFaces) {
      setFaceSplitError('至少保留一张脸给原人物');
      return;
    }
    if (!faceSplitConfirming) {
      setFaceSplitError('');
      setFaceSplitConfirming(true);
      return;
    }

    const profileRequest = facePersonRequestRef.current;
    faceSplitSubmittingRef.current = true;
    setFaceSplitSubmitting(true);
    setFaceSplitError('');
    try {
      const res = await splitPerson({
        personId: facePersonData.personId,
        moveFaceIds: Array.from(faceSplitMoveIds),
        keepFaceIds: reviewedFaces.map(face => String(face.faceId)).filter(id => !faceSplitMoveIds.has(id)),
        seedFaceIds: Array.from(faceSplitSeedIds).filter((id) => faceSplitMoveIds.has(String(id))),
        newPersonName: String(faceSplitNewName || '').trim()
      });
      Toast.success(`已拆出 ${res?.movedFaces ?? faceSplitMoveIds.size} 张脸到新人物 #${res?.newPersonId || ''}`);

      // 受影响照片的人脸缓存作废，查看器里的人脸框标签会重新拉取
      const movedPhotoIds = new Set(
        allPreviewFaces.
        filter((x) => x && faceSplitMoveIds.has(String(x.faceId))).
        map((x) => String(x.photoId || '')).
        filter(Boolean)
      );
      invalidateViewerFaces(movedPhotoIds);
      resetFaceSplitState();
      if (profileRequest && facePersonRequestRef.current === profileRequest) {
        void openFacePersonModal({ personId: facePersonData.personId }, res?.original);
      }
    } catch (err) {
      console.error('splitPerson failed', err);
      setFaceSplitError(err?.message || '拆分失败，请重试');
    } finally {
      faceSplitSubmittingRef.current = false;
      setFaceSplitSubmitting(false);
      setFaceSplitConfirming(false);
    }
  }, [facePersonData, faceSplitMoveIds, faceSplitSeedIds, faceSplitPreview, faceSplitNewName, faceSplitConfirming, resetFaceSplitState, invalidateViewerFaces, openFacePersonModal]);

  const handleFacePersonsMerged = React.useCallback((result, profileRequest) => {
    invalidateViewerFaces();
    if (!profileRequest || facePersonRequestRef.current !== profileRequest) return;
    const personId = result?.targetPersonId || result?.profile?.person?.personId;
    if (personId) void openFacePersonModal({ personId }, result.profile);
  }, [invalidateViewerFaces, openFacePersonModal]);

  const updateViewerFaceName = React.useCallback((personId, faceId, name) => {
    faceRead.invalidate();
    setViewerFaceMap(previous => Object.fromEntries(Object.entries(previous || {}).map(([key, list]) => [key,
      Array.isArray(list) ? list.map(face => {
        if (!face || typeof face !== 'object') return face;
        const sameFace = faceId && String(face.faceId || face.face_id) === String(faceId);
        const samePerson = personId && String(face.personId || face.person_id) === String(personId);
        return sameFace || samePerson ? { ...face, personId: personId || face.personId, personName: name, label: name } : face;
      }) : list,
    ])));
  }, [faceRead]);

  const profileRequest = facePersonRequestRef.current;
  const handlePersonProfileSaved = (id, person, fields) => {
    const name = person?.name ?? fields.personName;
    if (name && fields.personName !== undefined) updateViewerFaceName(id, null, name);
    setFacePersonData(previous => {
      if (!previous || previous.personId !== id) return previous;
      const updated = { ...previous, ...fields };
      if (name) { updated.personName = name; updated.displayName = name; }
      return updated;
    });
    if (facePersonRequestRef.current === profileRequest && facePersonData?.personId === id && fields.personName !== undefined) {
      setFacePersonEditName(name || '');
    }
  };

  const saveFacePersonName = React.useCallback(async (selectedPersonId) => {
    if (!facePersonData || facePersonData.readFailed) return;
    const controller = facePersonRequestRef.current;
    const nextName = String(facePersonEditName || '').trim();
    if (!nextName) {
      Toast.warning('请输入人物姓名');
      return;
    }

    if (!facePersonData.personId && !facePersonData.faceId) {
      Toast.warning('缺少人物或人脸标识，无法保存');
      return;
    }

    setFacePersonSaving(true);
    setFacePersonError('');
    if (!selectedPersonId) setFacePersonNameConflict(null);
    try {
      let data;
      if (facePersonData.personId) {
        data = await renameFacePerson({
          personId: facePersonData.personId,
          personName: nextName
        });
      } else {
        data = await labelFacePerson({
          faceId: facePersonData.faceId,
          ...(selectedPersonId ? {personId: selectedPersonId} : {personName: nextName})
        });
      }
      if (facePersonRequestRef.current !== controller) return;

      const normalized = normalizeFacePerson(data, {
        faceId: facePersonData.faceId || '',
        personId: facePersonData.personId || '',
        personName: nextName
      });
      const name = normalized.personName || nextName;
      setFacePersonData(previous => {
        if (previous?.personId && previous.personId === normalized.personId) return { ...previous, personName: name, displayName: name };
        return { ...normalized, personName: name, displayName: name };
      });
      setFacePersonEditName(name);
      setFacePersonNameConflict(null);
      updateViewerFaceName(normalized.personId, normalized.faceId, name);

      Toast.success('人物姓名已更新');
      if (data?.profilePending) void openFacePersonModal({
        faceId: normalized.faceId, personId: normalized.personId, personName: name,
      });
    } catch (err) {
      if (facePersonRequestRef.current !== controller) return;
      console.error('saveFacePersonName failed', err);
      const parsed = readErrorBody(err);
      let msg = serverMessage(parsed) || err?.message || '更新人物姓名失败';
      const isNameConflict = err?.status === 409 && (parsed?.error === 'person name already exists' || parsed?.existingPersonId || /person name already exists|同名|姓名/.test(msg));
      if (parsed?.error === 'AMBIGUOUS_PERSON_NAME' && parsed.candidates?.length) {
        setFacePersonNameConflict({ name: nextName, candidates: parsed.candidates });
        msg = '';
      } else if (isNameConflict) {
        msg = '已有同名人物档案，请先核对是否为同一个人。如为不同人物，可在人物资料中补充学工号或部门后保存。';
        setFacePersonNameConflict({ name: nextName });
      }
      setFacePersonError(msg);
      if (!isNameConflict) Toast.error(msg);
    } finally {
      if (facePersonRequestRef.current === controller) setFacePersonSaving(false);
    }
  }, [facePersonData, facePersonEditName, updateViewerFaceName, openFacePersonModal]);

  const openRelatedFacePhoto = React.useCallback((photo) => {
    if (!photo) return;
    const targetIdRaw = photo.id || photo.photoId || photo.photo_id || '';
    const targetId = targetIdRaw ? String(targetIdRaw) : '';
    const targetProjectIdRaw = photo.projectId || photo.project_id || '';
    const targetProjectId = targetProjectIdRaw ? String(targetProjectIdRaw).trim() : '';
    const hitIdx = targetId ? (photoMetas || []).findIndex((m) => String(getPhotoRecordId(m) || '') === targetId) : -1;
    if (hitIdx >= 0) {
      if (!openMediaRoute(targetId)) return;
      closeFacePersonModal();
      if (targetId) setFocusPhotoId(targetId);
      setViewerEnableOpenZoom(false);
      setViewerShowOriginal(false);
      setViewerIndex(hitIdx);
      return;
    }
    if (targetProjectId && typeof window !== 'undefined') {
      closeFacePersonModal();
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('projectId', targetProjectId);
        if (targetId) {
          url.searchParams.set('photoId', targetId);
          url.searchParams.set('focusPhotoId', targetId);
        } else {
          url.searchParams.delete('photoId');
          url.searchParams.delete('focusPhotoId');
        }
        url.searchParams.delete('q');
        if (navigate(url)) closeFacePersonModal();
        return;
      } catch (e) {


        // fallback below
      }}const url = photo.url || photo.thumbUrl || '';
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
  }, [photoMetas, closeFacePersonModal]);

  const getStoredFacesByPhotoId = React.useCallback((photoId) => {
    if (!photoId) return null;
    const sid = String(photoId);
    const meta = (photoMetas || []).find((m) => String(getPhotoRecordId(m) || '') === sid);
    if (!meta) return null;

    const faces = normalizeFaceDetections(meta);
    if (faces.length > 0) return faces;

    if (Array.isArray(meta.faces)) return [];
    const zeroCount = Number(meta.faceCount ?? meta.face_count ?? meta.facesCount ?? meta.faces_count);
    if (Number.isFinite(zeroCount) && zeroCount <= 0) return [];

    return null;
  }, [photoMetas]);

  const ensureViewerFacesCached = React.useCallback(async (photoId, signal) => {
    const sid = String(photoId);
    if (Array.isArray(viewerFaceMap[sid])) return viewerFaceMap[sid];
    const faces = await faceRead.read(sid, signal, getStoredFacesByPhotoId);
    if (signal?.aborted) throw signal.reason;
    setViewerFaceMap(previous => previous[sid] === faces ? previous : {...previous, [sid]:faces});
    setViewerFaceErrorMap(previous => previous[sid] ? {...previous, [sid]:''} : previous);
    return faces;
  }, [viewerFaceMap, getStoredFacesByPhotoId, faceRead]);

  React.useEffect(() => {
    if (!viewerToneVisible || !currentViewerPhotoId || Array.isArray(viewerFaceMap[currentViewerPhotoId])) {
      setViewerToneFacesLoading(false);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => { controller.abort(); setViewerToneFacesLoading(false); }, 2000);
    setViewerToneFacesLoading(true);
    ensureViewerFacesCached(currentViewerPhotoId, controller.signal).then(faces => {
      if (!controller.signal.aborted && faces.length) setViewerToneAnalyzing(true);
    }).catch(() => {}).finally(() => {
      window.clearTimeout(timer);
      if (!controller.signal.aborted) setViewerToneFacesLoading(false);
    });
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [viewerToneVisible, currentViewerPhotoId, viewerFaceMap, ensureViewerFacesCached]);

  const handleDetectViewerFaces = React.useCallback(async () => {
    const meta = photoMetas?.[viewerIndex] || null;
    const photoId = getPhotoRecordId(meta);
    if (!photoId) {
      Toast.warning('当前照片缺少ID，无法显示人脸框');
      return;
    }

    if (Array.isArray(viewerFaceMap[photoId])) {
      if (!viewerFaceMap[photoId].length) {
        Toast.info('未检测到人脸');
        return;
      }
      setViewerFaceOverlayVisible((prev) => !prev);
      return;
    }

    const signal = activeFaceRead.current?.signal;
    if (!signal) return;
    let faces;
    try {
      faces = await ensureViewerFacesCached(photoId, signal);
    } catch (error) {
      if (!signal.aborted && error?.name !== 'AbortError') Toast.warning(faceReadMessage(error));
      return;
    }
    if (signal.aborted) return;
    if (!faces.length) {
      Toast.info('未检测到人脸');
      return;
    }
    setViewerFaceOverlayVisible(true);
  }, [photoMetas, viewerIndex, viewerFaceMap, ensureViewerFacesCached]);

  React.useEffect(() => {
    if (!viewerVisible || !viewerFaceOverlayVisible) return;
    if (!currentViewerPhotoId) return;
    if (Array.isArray(viewerFaceMap[currentViewerPhotoId])) return;
    const controller = new AbortController();
    ensureViewerFacesCached(currentViewerPhotoId, controller.signal).catch(error => {
      if (!controller.signal.aborted && error?.name !== 'AbortError') setViewerFaceErrorMap(previous => ({...previous, [currentViewerPhotoId]:faceReadMessage(error)}));
    });
    return () => controller.abort();
  }, [viewerVisible, viewerFaceOverlayVisible, currentViewerPhotoId, viewerFaceMap, ensureViewerFacesCached]);

  React.useEffect(() => {
    if (viewerVisible) return;
    setViewerFaceOverlayVisible(false);
    closeFacePersonModal();
  }, [viewerVisible, closeFacePersonModal]);

  React.useEffect(() => {
    closeFacePersonModal();
  }, [viewerIndex, closeFacePersonModal]);

  const viewerCount = images.length || 0;
  const activeViewerSeq = viewerSeq || (onlyOwnUploads ? mediaFilteredIndexes : null);
  const sequenceLength = activeViewerSeq ? activeViewerSeq.length : viewerCount;
  const sequencePosition = activeViewerSeq ? activeViewerSeq.indexOf(viewerIndex) : viewerIndex;
  const neighborIndex = direction => {
    if (sequencePosition < 0 || sequenceLength <= 1) return viewerIndex;
    const position = (sequencePosition + direction + sequenceLength) % sequenceLength;
    return activeViewerSeq ? activeViewerSeq[position] : position;
  };
  const prevViewerIndex = neighborIndex(-1);
  const nextViewerIndex = neighborIndex(1);
  const viewerMediaSrc = viewerVisible ? getViewerTargetSrc(viewerIndex, viewerShowOriginal) : '';
  const viewerAdjustments = viewerToneVisible ? viewerToneDraft : currentViewerAdjustment;

  React.useEffect(() => {
    if (!viewerVisible) return;
    // The current media is already mounted. Warm only the photos reachable by the next or previous action.
    const urls = new Set();
    for (const idx of [prevViewerIndex, nextViewerIndex]) {
      if (idx !== viewerIndex && !isVideoMeta(photoMetas?.[idx])) urls.add(getViewerTargetSrc(idx, false));
    }
    for (const src of urls) {
      if (!src || src === viewerMediaSrc) continue;
      const image = new Image();
      image.src = src;
      image.decode?.().catch(() => {});
    }
  }, [viewerVisible, viewerIndex, viewerMediaSrc, prevViewerIndex, nextViewerIndex, getViewerTargetSrc, photoMetas]);

  React.useLayoutEffect(() => {
    const video = viewerVideoRef.current;
    return () => {
      video?.pause();
      if (pendingVideoSeek.current?.video === video) pendingVideoSeek.current = null;
    };
  }, [viewerVisible, viewerIndex, viewerMediaSrc]);

  const navigateViewer = React.useCallback((step) => {
    if (!viewerVisible || sequenceLength <= 1) return;
    setViewerEnableOpenZoom(false);
    const direction = step > 0 ? 1 : -1;
    const nextIndex = direction > 0 ? nextViewerIndex : prevViewerIndex;
    if (nextIndex === viewerIndex) return;
    const photoId = getPhotoRecordId(photoMetas[nextIndex]);
    if (photoId && !openMediaRoute(photoId)) return;
    setViewerDirection(direction);
    setViewerIndex(nextIndex);
  }, [viewerVisible, sequenceLength, viewerIndex, prevViewerIndex, nextViewerIndex, photoMetas]);

  const openViewerAt = React.useCallback((index, immediateSrc = '') => {
    if (index < 0) return;
    const photoId = getPhotoRecordId(photoMetas[index]);
    if (photoId && !openMediaRoute(photoId)) return;
    const warmSrc = immediateSrc || getViewerTargetSrc(index, false);
    setViewerEnableOpenZoom(true);
    if (warmSrc) {
      const img = new Image();
      img.src = warmSrc;
    }
    setViewerIndex(index);
    setViewerShowOriginal(false);
    setViewerVisible(true);
    setViewerSeq(null); // 普通打开走整册顺序；找我等场景在调用后另行设序列
  }, [getViewerTargetSrc, photoMetas]);

  // 拍照找我：命中照片 → 打开查看器,且翻页限定在命中集合内(按相似度顺序)
  const [findMeOpen, setFindMeOpen] = React.useState(false);
  const handleFindMePick = React.useCallback((m, allMatches) => {
    const indexes = new Map(photoMetas.map((photo, index) => [getPhotoRecordId(photo), index]));
    const idx = indexes.get(String(m.photoId));
    if (idx == null) { Toast.info('这张照片当前不在画廊列表里（可能被筛选条件过滤）'); return; }
    setFindMeOpen(false);
    openViewerAt(idx);
    setViewerSeq(allMatches.map(match => indexes.get(String(match.photoId))).filter(index => index != null));
  }, [photoMetas, openViewerAt]);

  const lastAutoOpenedPhotoKeyRef = React.useRef('');
  React.useEffect(() => {
    if (!routePhotoId && !initialOpenPhotoSrc) {
      if (lastAutoOpenedPhotoKeyRef.current) {
        lastAutoOpenedPhotoKeyRef.current = '';
        setViewerVisible(false);setViewerToneVisible(false);
        setViewerEnableOpenZoom(false);setViewerShowOriginal(false);
      }
      return;
    }
    if (loading) return;
    if (!Array.isArray(photoMetas) || !photoMetas.length) return;
    const key = `${String(projectId || '')}:${routePhotoId || initialOpenPhotoSrc}`;
    if (lastAutoOpenedPhotoKeyRef.current === key) return;
    const idx = findProjectPreviewIndex(photoMetas, { photoId: routePhotoId, src: initialOpenPhotoSrc }, resolveAssetUrl);
    if (idx < 0) return;
    const targetPhotoId = getPhotoRecordId(photoMetas[idx]);
    lastAutoOpenedPhotoKeyRef.current = key;
    if (!viewerVisible || viewerIndex !== idx) openViewerAt(idx, getViewerTargetSrc(idx, false));
    if (typeof onInitialOpenPhotoHandled === 'function') {
      onInitialOpenPhotoHandled(targetPhotoId);
    }
  }, [routePhotoId, initialOpenPhotoSrc, loading, photoMetas, projectId, openViewerAt, getViewerTargetSrc, onInitialOpenPhotoHandled, viewerVisible, viewerIndex]);

  const closeViewer = React.useCallback(() => {
    if (new URLSearchParams(window.location.search).has('photoId')) {
      closeMediaRoute();return;
    }
    setViewerVisible(false);
    setViewerToneVisible(false);
    setViewerEnableOpenZoom(false);
    setViewerShowOriginal(false);
  }, []);
  const { dialogRef, closeButtonRef } = useMediaViewerDialog(viewerVisible, closeViewer, navigateViewer);

  const handleViewerPointerDown = React.useCallback((e) => {
    if (viewerToneVisible) return;
    if (e.target instanceof Element && e.target.closest('video, button, input, a')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    viewerPointerRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY
    };
  }, [viewerToneVisible]);

  const handleViewerPointerUp = React.useCallback((e) => {
    const state = viewerPointerRef.current;
    if (!state.active) return;
    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;
    viewerPointerRef.current = { active: false, pointerId: null, startX: 0, startY: 0 };
    if (Math.abs(dx) < 48 || Math.abs(dx) <= Math.abs(dy)) return;
    navigateViewer(dx < 0 ? 1 : -1);
  }, [navigateViewer]);

  const handleViewerPointerCancel = React.useCallback(() => {
    viewerPointerRef.current = { active: false, pointerId: null, startX: 0, startY: 0 };
  }, []);

  React.useEffect(() => {
    if (!initialOpenUpload || uploadLinkHandled.current || loading) return;
    uploadLinkHandled.current = true;
    if (!error && project && canUploadPhotos) setUploadMode(true);else
    if (!error) Toast.warning('当前账号没有该相册的上传权限');
    onInitialUploadHandled?.();
  }, [initialOpenUpload, loading, error, project, canUploadPhotos, onInitialUploadHandled]);

  React.useEffect(() => {
    if (!canUploadPhotos) return;
    warmUploadApiProbe();
  }, [canUploadPhotos]);

  // ========== Photo Editing Handlers ==========
  const viewerSavedDescription = photoDescMap[currentViewerPhotoId] ?? currentViewerMeta?.description ?? '';
  const viewerSavedTags = photoTagsMap[currentViewerPhotoId] ?? extractPhotoSemantic(currentViewerMeta).tags;
  const viewerEditDescription = draftDescription ?? viewerSavedDescription;
  const viewerEditTags = draftTags ?? viewerSavedTags;
  const viewerDraftTags = appendTagDraft(viewerEditTags, viewerEditTagInput);
  const descriptionChanged = viewerEditDescription !== viewerSavedDescription;
  const tagsChanged = JSON.stringify(viewerDraftTags) !== JSON.stringify(viewerSavedTags);
  const viewerEditDirty = descriptionChanged || tagsChanged;
  const resetViewerPhotoEdit = React.useCallback(() => {
    setDraftDescription(null);
    setDraftTags(null);
    setViewerEditTagInput('');
    setViewerEditError('');
  }, []);
  React.useLayoutEffect(() => {
    resetViewerPhotoEdit();
    setViewerEditSaving(false);
    return () => {
      viewerEditRequest.current?.abort();
      viewerEditRequest.current = null;
    };
  }, [viewerVisible, currentViewerPhotoId, resetViewerPhotoEdit]);
  React.useEffect(() => {
    if (!viewerVisible || !(viewerEditDirty || viewerToneVisible && toneDirty || viewerToneSaving || viewerEditSaving)) return undefined;
    const unblock = getNavigation().block((next) => {
      const current = new URL(window.location.origin + route.url),target = new URL(next, window.location.origin);
      if (current.pathname === target.pathname && ['projectId', 'photoId'].every((key) => current.searchParams.get(key) === target.searchParams.get(key))) return true;
      if (viewerToneSaving || viewerEditSaving) {Toast.info('正在保存，请稍候再离开');return false;}
      return window.confirm('有尚未保存的照片修改，离开将丢弃这些修改。是否继续？');
    });
    const beforeUnload = (event) => {event.preventDefault();event.returnValue = '';};
    window.addEventListener('beforeunload', beforeUnload);
    return () => {unblock();window.removeEventListener('beforeunload', beforeUnload);};
  }, [viewerVisible, viewerEditDirty, viewerToneVisible, toneDirty, viewerToneSaving, viewerEditSaving, route.url]);


  const applyPhotoMetadata = React.useCallback((photoId, data) => {
    const tags = readPhotoTags(data.tags);
    const description = data.description ?? '';
    setPhotoTagsMap(previous => ({ ...previous, [photoId]: tags.filter(tag => !AI_QUALITY_TAGS.includes(tag)) }));
    setPhotoDescMap(previous => ({ ...previous, [photoId]: description }));
    setPhotoMetas(previous => previous.map(item => getPhotoRecordId(item) === photoId
      ? { ...item, tags, description, descriptionSource: data.descriptionSource, tagsSource: data.tagsSource } : item));
  }, []);
  const saveViewerPhotoEdit = async () => {
    if (viewerEditRequest.current || !viewerEditDirty) return;
    if (!canEditItem(currentViewerMeta)) return Toast.warning('没有修改这张照片或视频的权限');
    if (!currentViewerPhotoId) return Toast.warning('无法获取照片 ID');
    const payload = {};
    if (descriptionChanged) payload.description = viewerEditDescription;
    if (tagsChanged) {
      const qualityTags = readPhotoTags(currentViewerMeta?.tags).filter(tag => AI_QUALITY_TAGS.includes(tag));
      payload.tags = [...new Set([...viewerDraftTags, ...qualityTags])];
    }
    const controller = new AbortController();
    viewerEditRequest.current = controller;
    const timeout = setTimeout(() => controller.abort(), 20000);
    setViewerEditSaving(true);
    setViewerEditError('');
    try {
      const data = await updatePhoto(currentViewerPhotoId, payload, { signal: controller.signal });
      if (viewerEditRequest.current !== controller) return;
      applyPhotoMetadata(currentViewerPhotoId, data);
      resetViewerPhotoEdit();
      Toast.success('已保存信息');
    } catch (error) {
      if (viewerEditRequest.current !== controller) return;
      const message = controller.signal.aborted ? '保存超时，请重试'
        : error.status === 403 ? '没有修改这张照片或视频的权限' : error.message || '保存失败，请重试';
      setViewerEditError(message);
    } finally {
      clearTimeout(timeout);
      if (viewerEditRequest.current === controller) {
        viewerEditRequest.current = null;
        setViewerEditSaving(false);
      }
    }
  };

  // Revalidate membership on reopen; the server reuses grouping by data revision.
  const loadSimGroups = React.useCallback(async () => {
    if (!projectId) return { groups: [], photos: {} };
    if (simRequestRef.current) return simRequestRef.current.promise;
    const controller = new AbortController();
    const active = { controller, promise: null };
    simRequestRef.current = active;
    const timeout = setTimeout(() => {active.timedOut = true;controller.abort();}, 90000);
    setSimLoading(simGroups === null);
    setSimError(null);
    active.promise = (async () => {
      try {
        const url = `/api/similarity/groups/simple?projectId=${projectId}${readOnly ? '&demo=1' : ''}`;
        const data = await request(url, { signal: controller.signal });
        if (!Array.isArray(data?.groups) || data.groups.some((group) => !Array.isArray(group))) throw Error('分组数据不完整，请重试');
        const groups = data.groups;
        const map = await hydrateSimilarityPhotos(groups, photoMetas,
        (id) => request(`/api/photos/${id}`, { signal: controller.signal }), { readOnly, signal: controller.signal });
        if (controller.signal.aborted) return { groups: [], photos: {} };
        setSimGroups(groups);setSimPhotos(map);
        return { groups, photos: map };
      } catch (e) {
        if (!controller.signal.aborted || active.timedOut && simRequestRef.current === active) {
          setSimError(e.message || '加载失败，请重试');
          setSimGroups(null);setSimPhotos({});
        }
        return { groups: [], photos: {} };
      } finally {
        clearTimeout(timeout);
        if (simRequestRef.current === active) {simRequestRef.current = null;setSimLoading(false);}
      }
    })();
    return active.promise;
  }, [projectId, simGroups, readOnly, photoMetas]);

  const openSimilarityModal = React.useCallback(() => {
    if (!projectId) return;
    setSimModalVisible(true);
    loadSimGroups();
  }, [projectId, loadSimGroups]);

  // 关闭时一并重置批量选择态：×/遮罩/Esc/跳查看器等任何关闭路径都不把选择模式泄漏到下次打开
  const closeSimilarityModal = React.useCallback(() => {
    setSimModalVisible(false);
    setSimDeleteMode(false);
    setSimSelectedMap({});
  }, []);

  const toggleSimSelect = React.useCallback((id) => {
    if (!canDeleteItem(simPhotos[id])) return;
    setSimSelectedMap((prev) => {
      const next = Object.assign({}, prev || {});
      if (next[id]) delete next[id];else next[id] = true;
      return next;
    });
  }, [canDeleteItem, simPhotos]);

  // 相似弹窗删除公共例程：批量与单张共用（同步剪除分组/元数据/主画廊/选中态）
  const performSimDelete = React.useCallback(async (ids) => {
    if (ids.some((id) => !canDeleteItem(simPhotos[id]))) {
      Toast.warning('只能删除自己上传的照片和视频');
      return false;
    }
    try {
      setSimDeleting(true);
      const res = await deletePhotos(ids);
      // 与主画廊 confirmDelete 一致：只按服务端确认的结果提示；已不存在的照片也从本地剪掉
      const deleted = (res && (res.deletedIds || res.deleted || res.deleted_ids) || []).map(String);
      const notFound = (res && (res.notFoundIds || res.not_found_ids || res.notFound) || []).map(String);
      const removed = deleted.length || notFound.length ?
      Array.from(new Set(deleted.concat(notFound))) :
      ids.map(String); // 服务端未回明细时退回按请求剪除
      if (notFound.length) Toast.warning(`${notFound.length} 张照片已不存在，已同步移除`);
      if (deleted.length) Toast.success(`已删除 ${deleted.length} 张照片`);else
      if (!notFound.length) Toast.success('删除成功');
      setSimGroups((prev) => (prev || []).map((g) => g.filter((id) => !removed.includes(String(id)))).filter((g) => g.length > 1));
      setSimPhotos((prev) => {const next = Object.assign({}, prev || {});removed.forEach((id) => delete next[id]);return next;});
      setImages((prev) => (prev || []).filter((src, idx) => {const m = photoMetas && photoMetas[idx];return !(m && removed.includes(String(m.id)));}));
      setPhotoMetas((prev) => (prev || []).filter((m) => !removed.includes(String(m.id))));
      setSimSelectedMap((prev) => {
        const next = Object.assign({}, prev || {});
        removed.forEach((id) => delete next[id]);
        return next;
      });
      return true;
    } catch (e) {
      console.error('sim delete failed', e);
      Toast.error(getPhotoDeleteErrorMessage(e));
      return false;
    } finally {
      setSimDeleting(false);
    }
  }, [photoMetas, setPhotoMetas, canDeleteItem, simPhotos]);

  const confirmSimDelete = React.useCallback(() => {
    if (DISABLE_DELETE_FEATURE) {
      Toast.warning('删除功能已禁用');
      return;
    }
    const ids = simSelectedIds;
    if (!ids.length) return Toast.warning('请先选择要删除的照片');
    Modal.confirm({
      title: '确认删除所选照片',
      okText: '删除所选照片',
      okButtonProps: { type: 'danger' },
      content: `删除后不可恢复，确定要删除 ${ids.length} 张照片吗？`,
      onOk: async () => {
        const ok = await performSimDelete(ids);
        if (ok) setSimDeleteMode(false);
      }
    });
  }, [simSelectedIds, performSimDelete, DISABLE_DELETE_FEATURE]);

  // 单张直删（缩略图角标垃圾桶）
  const confirmSimDeleteOne = React.useCallback((id, titleText) => {
    if (DISABLE_DELETE_FEATURE) {
      Toast.warning('删除功能已禁用');
      return;
    }
    Modal.confirm({
      title: '确认删除照片',
      okText: '删除照片',
      okButtonProps: { type: 'danger' },
      content: `删除后不可恢复，确定要删除「${titleText || `#${id}`}」吗？`,
      onOk: () => performSimDelete([String(id)])
    });
  }, [performSimDelete, DISABLE_DELETE_FEATURE]);

  const selectLowerScoredPhotos = React.useCallback((group, lowerIds) => {
    setSimSelectedMap((previous) => {
      const next = { ...previous };
      for (const id of group) {
        if (lowerIds.has(String(id)) && canDeleteItem(simPhotos[id])) next[id] = true;
        else delete next[id];
      }
      return next;
    });
  }, [canDeleteItem, simPhotos]);

  // 一键合影救场（查看器入口）：AI 语义识别为"合影"的照片才在 dock 浮现入口，
  // 打开确认层后自动定位这张照片所在的连拍相似组；关层不打断后台任务
  const isGroupPhotoMeta = React.useCallback((meta) => {
    if (!meta) return false;
    if (readPhotoTags(meta.tags).some(tag => tag.includes('合影'))) return true;
    return String(meta.description || meta.desc || '').includes('合影');
  }, []);

  // 合成产物追加到主画廊末尾（不动已有索引，避免查看器错位；下次进页面按服务端排序归位）
  const appendRescuedPhoto = React.useCallback(async (photoId) => {
    try {
      const p = await getPhotoById(photoId);
      if (!p || !p.id) return;
      const thumbSrc = resolveAssetUrl(getPhotoThumbCandidate(p)) || resolveAssetUrl(p.thumbUrl || p.url);
      const originalSrc = resolveAssetUrl(getPhotoOriginalCandidate(p)) || resolveAssetUrl(p.url);
      if (!thumbSrc) return;
      setImages((prev) => [...(prev || []), thumbSrc]);
      setPhotoMetas((prev) => [...(prev || []), { ...p, thumbSrc, originalSrc }]);
    } catch (e) {
      console.warn('append rescued photo failed', e);
    }
  }, []);

  const openViewerRescue = React.useCallback(async (meta) => {
    const photoId = meta && (meta.id || meta.photoId || meta.photo_id);
    if (!photoId) return;
    const sid = String(photoId);
    setViewerRescue({ phase: 'loading', photoId: sid });
    // 当前照片就是基底；连拍相似组的其他照片作为默认参考（可取消）。
    // 没有连拍也能开始 —— 后端会自动从人脸库找同一人的其他脸。
    const { groups } = await loadSimGroups();
    const group = (groups || []).find((g) => (g || []).map(String).includes(sid));
    const refIds = (group || []).map(String).filter((id) => id !== sid).slice(0, 4);
    const picked = {};
    refIds.forEach((id) => {picked[id] = true;});
    setViewerRescue({ phase: 'pick', photoId: sid, refIds, pickedMap: picked });
  }, [loadSimGroups]);

  const toggleViewerRescuePick = React.useCallback((id) => {
    setViewerRescue((prev) => {
      if (!prev || prev.phase !== 'pick') return prev;
      const next = Object.assign({}, prev.pickedMap || {});
      if (next[id]) delete next[id];else next[id] = true;
      return { ...prev, pickedMap: next };
    });
  }, []);

  const startViewerRescue = React.useCallback(async () => {
    if (!viewerRescue || viewerRescue.phase !== 'pick') return;
    const refs = Object.keys(viewerRescue.pickedMap || {});
    if (refs.length > 4) {Toast.warning('参考照片最多 4 张');return;}
    setViewerRescue({ ...viewerRescue, phase: 'running', step: '排队中' });
    try {
      const job = await runGroupRescueJob({ basePhotoId: viewerRescue.photoId, referencePhotoIds: refs }, (step) => {
        setViewerRescue((prev) => prev && prev.phase === 'running' ? { ...prev, step } : prev);
      });
      if (job.status === 'done') {
        if (job.resultPhotoId) appendRescuedPhoto(job.resultPhotoId);
        Toast.success(`合影救场完成：替换了 ${job.replacedCount} 张人脸，新照片已加入相册`);
        setViewerRescue((prev) => prev ? { ...prev, phase: 'done', replacedCount: job.replacedCount, resultPhotoId: job.resultPhotoId } : prev);
      } else if (job.status === 'done_noop') {
        setViewerRescue((prev) => prev ? { ...prev, phase: 'noop', step: job.step || '这张合影里每个人已是最佳状态' } : prev);
      } else {
        setViewerRescue((prev) => prev ? { ...prev, phase: 'failed', error: job.error || '未知错误' } : prev);
      }
    } catch (e) {
      console.error('viewer rescue failed', e);
      setViewerRescue((prev) => prev ? { ...prev, phase: 'failed', error: '任务提交或进度查询失败' } : prev);
    }
  }, [viewerRescue, appendRescuedPhoto]);

  const closeViewerRescue = React.useCallback(() => {
    setViewerRescue((prev) => {
      if (prev && prev.phase === 'running') {
        Toast.info('合成继续在后台进行，完成后会提示');
        return { ...prev, hidden: true }; // 保留任务态，完成 Toast 仍会触发
      }
      return null;
    });
  }, []);

  // 选择模式下按组全选/取消全选
  const toggleSimSelectGroup = React.useCallback((group) => {
    setSimSelectedMap((prev) => {
      const next = Object.assign({}, prev || {});
      const ids = (group || []).map((id) => String(id)).filter((id) => canDeleteItem(simPhotos[id]));
      const allSelected = ids.length > 0 && ids.every((id) => next[id]);
      if (allSelected) ids.forEach((id) => delete next[id]);else
      ids.forEach((id) => {next[id] = true;});
      return next;
    });
  }, [canDeleteItem, simPhotos]);

  const addRecommendationTag = async () => {
    if (!canEditItem(currentViewerMeta)) return Toast.warning('没有修改这张照片的权限');
    if (!currentViewerPhotoId) return Toast.warning('无法获取照片 ID');
    if (viewerSavedTags.includes('推荐')) return Toast.info('该照片已有“推荐”标签');
    try {
      const data = await updatePhoto(currentViewerPhotoId, { recommend: true });
      applyPhotoMetadata(currentViewerPhotoId, data);
      Toast.success('已添加推荐标签');
    } catch (error) {
      Toast.error(error.message || '添加推荐标签失败，请重试');
    }
  };

  const masonryBuckets = React.useMemo(() => {
    const cols = Math.max(1, masonryColumns);
    const buckets = Array.from({ length: cols }, () => ({ h: 0, items: [] }));
    visiblePhotoItems.forEach(({ src, idx }) => {
      const ratio = imageRatios[src] || 1.5;
      const estHeight = 1 / Math.max(0.2, ratio);
      let minCol = 0;
      for (let i = 1; i < buckets.length; i += 1) {
        if (buckets[i].h < buckets[minCol].h) minCol = i;
      }
      buckets[minCol].items.push({ src, idx });
      buckets[minCol].h += estHeight;
    });
    return buckets.map((b) => b.items);
  }, [visiblePhotoItems, imageRatios, masonryColumns]);

  const buildTransferItem = React.useCallback(index => {
    const meta = photoMetas[index];
    if (!meta || meta.uploadPlaceholder) return null;
    const id = getPhotoRecordId(meta);
    const url = meta.originalSrc || meta.url || meta.thumbSrc || images[index];
    if (!url) return null;
    const { description, tags } = getPhotoSemanticState(meta);
    return {
      id: id || url, url, thumbSrc: meta.thumbSrc || images[index] || url,
      description, tags, mediaType: getMediaTypeFromItem(meta),
      projectId: meta.projectId || meta.project_id || projectId || resolvedProject?.id || null,
      projectTitle: title, eventDate: meta.eventDate || resolvedProject?.eventDate || null,
      photographerId: meta.photographerId || meta.photographer_id || null,
      photographerName: meta.photographerName || meta.photographer_name || '',
      faceNames: extractFaceNames(meta, viewerFaceMap[id]),
    };
  }, [photoMetas, images, getPhotoSemanticState, projectId, resolvedProject, title, viewerFaceMap]);

  React.useEffect(() => {
    if (!stationSelectionRef) return;
    stationSelectionRef.current = () => selectedIndexes.map(buildTransferItem).filter(Boolean);
    return () => { stationSelectionRef.current = null; };
  }, [stationSelectionRef, selectedIndexes, buildTransferItem]);

  const getDragSelectionIndexes = React.useCallback(index =>
    selectedMap[index] ? selectedIndexes : [index], [selectedMap, selectedIndexes]);

  const handlePhotoDragStart = React.useCallback((e, index) => {
    setPhotoDragActive(true);
    try {
      const dragIndexes = getDragSelectionIndexes(index);
      const items = dragIndexes.map(buildTransferItem).filter(Boolean);
      if (!items.length) { setPhotoDragActive(false); e.preventDefault(); return; }
      writeDraggedPhotos(e.dataTransfer, items);
      const preview = document.createElement('div');
      preview.className = 'detail-photo-drag-preview';
      const img = document.createElement('img');
      img.src = items[0].thumbSrc || items[0].url || '';
      img.draggable = false;
      preview.appendChild(img);
      if (items.length > 1) {
        const badge = document.createElement('span');
        badge.textContent = String(items.length);
        preview.appendChild(badge);
      }
      document.body.appendChild(preview);
      dragPreviewRef.current = preview;
      e.dataTransfer.setDragImage(preview, 24, 20);
      try {
        window.dispatchEvent(new CustomEvent('mamage-photo-drag-start'));
      } catch (evtErr) {


        // ignore
      }} catch (err) {console.warn('photo dragstart failed', err);
    }
  }, [buildTransferItem, getDragSelectionIndexes]);

  const handlePhotoDragEnd = React.useCallback(() => {
    setPhotoDragActive(false);
    setRailDropKey(null);
    try {
      if (dragPreviewRef.current) {
        dragPreviewRef.current.remove();
        dragPreviewRef.current = null;
      }
      try {
        window.dispatchEvent(new CustomEvent('mamage-photo-drag-end'));
      } catch (evtErr) {


        // ignore
      }} catch (err) {

      // ignore
    }}, []);
  const galleryCaptionId = React.useId();
  const renderPhotoItem = React.useCallback((src, overallIndex) => {
    const readyKey = `${overallIndex}|${src}`;
    const isReady = !!detailImageReadyMap[readyKey];
    const ratio = imageRatios[src] || 1.5;
    const meta = photoMetas?.[overallIndex] || {};
    const isVideo = isVideoMeta(meta);
    const videoUploadState = isVideo ? getVideoUploadState(meta) : '';
    const videoUnavailable = videoUploadState === 'processing' || videoUploadState === 'failed';
    const captionId = `${galleryCaptionId}-${overallIndex}`;
    const photoName = meta.title || meta.originalFilename || `第 ${overallIndex + 1} 张`;
    const mediaSrc = isVideo ? meta.thumbSrc || meta.thumbUrl || src || meta.originalSrc || meta.url : src;
    const videoPosterSrc = isVideo && isImageUrl(mediaSrc) ? mediaSrc : '';
    const semanticState = isVideo ? { tags: [], description: '', pending: false, failed: false } : getPhotoSemanticState(meta);
    const timelineLabel = getPhotoTimelineSectionLabel(meta, uploadTimelineSections);
    const adjustments = getAdjustmentForPhoto(meta);
    const adjustmentStyle = getPhotoAdjustmentStyle(adjustments);
    const useExactThumbnailTone = !isDefaultPhotoAdjustments(adjustments);
    return (
      <div className={`detail-photo-item${searchKeywordTrimmed ? ' search-result-enter' : ''}${String(getPhotoRecordId(meta) || '') === highlightedPhotoId ? ' is-photo-focused' : ''}`} key={meta.id || overallIndex}
      data-photo-id={getPhotoRecordId(meta) || undefined} tabIndex={-1}
      style={{ aspectRatio: galleryMode === 'grid' || searchKeywordTrimmed ? '1 / 1' : undefined, '--search-order': overallIndex % 8 }}>
      <div className="detail-photo">
        <div style={{ position: 'relative' }}>
          {isVideo ?
            <button
              type="button"
              aria-describedby={captionId}
              className={`detail-video-thumb${videoUnavailable ? ' is-unavailable' : ''}${videoUploadState === 'failed' ? ' is-failed' : ''}`}
              draggable={!videoUnavailable}
              onDragStart={(e) => handlePhotoDragStart(e, overallIndex)}
              onDragEnd={handlePhotoDragEnd}
              onMouseEnter={() => setHoveredPhotoIdx(overallIndex)}
              onMouseLeave={() => setHoveredPhotoIdx(-1)}
              onClick={(e) => {
                if (videoUploadState === 'processing') {
                  Toast.info('视频已上传，正在转码，完成后可观看');
                  return;
                }
                if (videoUploadState === 'failed') {
                  Toast.warning('视频处理失败，请重新上传');
                  return;
                }
                if (deleteMode) {
                  toggleSelect(overallIndex);
                } else if (overallIndex >= 0) {
                  openViewerAt(overallIndex, mediaSrc || images[overallIndex] || '');
                }
              }}
              style={{ cursor: videoUnavailable ? 'not-allowed' : deleteMode ? 'pointer' : 'zoom-in', aspectRatio: galleryMode === 'masonry' ? `${ratio}` : undefined }}
              aria-label={videoUnavailable ? '视频转码中' : '打开视频'}
              aria-disabled={videoUnavailable ? 'true' : undefined}>
              
              {videoPosterSrc ?
              <img
                src={videoPosterSrc}
                className={`detail-photo-img detail-video-thumb-media${isReady ? ' is-ready' : ''}`}
                alt={`${title}-${overallIndex}`}
                loading="lazy"
                decoding="async"
                onLoad={(event) => {
                  handleImageLoad(src, event);
                  setDetailImageReadyMap((prev) => prev[readyKey] ? prev : { ...prev, [readyKey]: true });
                }} /> :


              <span className="detail-video-thumb-placeholder" aria-hidden="true">
                  <span>VIDEO</span>
                </span>
              }
              {videoUnavailable ?
              <span className="detail-video-processing-mark" aria-hidden="true" /> :

              <span className="detail-video-play" aria-hidden="true">▶</span>
              }
              <span className={`detail-video-badge${videoUnavailable ? ' is-processing' : ''}`}>
                {videoUploadState === 'failed' ? '处理失败' : videoUploadState === 'processing' ? '已上传 · 转码中' : '视频'}
              </span>
            </button> :

            <button type="button" className="detail-photo-open"
              aria-label={`${deleteMode ? '选择照片' : '打开照片'} ${photoName}`} aria-describedby={captionId}
              onClick={event => {
                if (deleteMode) toggleSelect(overallIndex);
                else openViewerAt(overallIndex, event.currentTarget.querySelector('img[data-original]')?.currentSrc || src);
              }}>
            <ViewerToneImage
              src={src}
              photoId={getPhotoRecordId(meta)}
              adjustments={adjustments}
              exact={useExactThumbnailTone}
              maxSize={720}
              pixelVariant="thumb"
              hiddenImageInteractive
              alt=""
              loading="lazy"
              decoding="async"
              className={`detail-photo-img${isReady ? ' is-ready' : ''}`}
              draggable
              onDragStart={(e) => handlePhotoDragStart(e, overallIndex)}
              onDragEnd={handlePhotoDragEnd}
              onLoad={(event) => {
                handleImageLoad(src, event);
                setDetailImageReadyMap((prev) => prev[readyKey] ? prev : { ...prev, [readyKey]: true });
              }}
              style={{ display: 'block', cursor: deleteMode ? 'pointer' : 'zoom-in', aspectRatio: galleryMode === 'masonry' ? `${ratio}` : undefined, ...(adjustmentStyle || {}) }}
              data-original={photoMetas && photoMetas[overallIndex] ? photoMetas[overallIndex].originalSrc || images[overallIndex] : images[overallIndex]}
              data-tried="0"
              onError={(e) => {
                try {
                  const img = e.target;
                  const tried = img.getAttribute('data-tried');
                  if (tried === '0') {
                    img.setAttribute('data-tried', '1');
                    const original = img.getAttribute('data-original');
                    if (original) img.src = original;
                  }
                } catch (err) {}
              }}
              onMouseEnter={() => setHoveredPhotoIdx(overallIndex)}
              onMouseLeave={() => setHoveredPhotoIdx(-1)}
              />
            </button>

            }
          {(() => {
              const rawName = meta.photographerName || meta.photographer_name || meta.photographer || (meta.photographerId ? String(meta.photographerId) : null) || (meta.photographer_id ? String(meta.photographer_id) : null);
              const hasName = rawName && String(rawName).trim();
              let photographerLabel = null;
              if (hasName) {
                photographerLabel = String(rawName);
              } else {
                try {
                  const list = project && (project.photos || project.images || project.gallery) || initialProject && (initialProject.photos || initialProject.images || initialProject.gallery) || [];
                  const found = Array.isArray(list) ? list.find((p) => p && (String(p.id) === String(meta.id) || String(p.photoId) === String(meta.id))) : null;
                  const fb = found ? found.photographerName || found.photographer || found.photographer_name || found.photographerId || found.photographer_id : null;
                  if (fb) photographerLabel = String(fb);
                } catch (e) {}
                if (!photographerLabel) {
                  photographerLabel = meta.photographerId ? `摄影师#${meta.photographerId}` : meta.photographer_id ? `摄影师#${meta.photographer_id}` : '未知摄影师';
                }
              }
              return (
                <div id={captionId} className={searchKeywordTrimmed && meta.matchEvidence ? 'detail-photo-chip-row has-search-evidence' : 'detail-photo-chip-row'}>
                {searchKeywordTrimmed && meta.matchEvidence
                  ? <SearchMatchEvidence className="detail-photo-chip" evidence={meta.matchEvidence} />
                  : <div className="detail-photo-chip" title={photographerLabel}>{photographerLabel}</div>}
                {timelineLabel ?
                  <div className="detail-photo-chip detail-photo-chip--section" title={timelineLabel}>{timelineLabel}</div> :
                  null}
              </div>);

            })()}
          {deleteMode &&
            <label className="detail-photo-select" onClick={(event) => event.stopPropagation()}>
              <input type="checkbox" className="mamage-photo-check-input"
              checked={!!selectedMap[String(overallIndex)]}
              onChange={() => toggleSelect(overallIndex)}
              aria-label={`${selectedMap[String(overallIndex)] ? '取消选择' : '选择'}第 ${overallIndex + 1} 个${isVideo ? '视频' : '照片'}`} />
              <span className="mamage-photo-checkmark" aria-hidden="true" />
            </label>
            }
          {!isVideo && (hoveredPhotoIdx === overallIndex || semanticState.pending || semanticState.failed) && !deleteMode &&
            <div className={`detail-tag-overlay${semanticState.pending ? ' is-analysis-pending' : ''}${semanticState.failed ? ' is-analysis-failed' : ''}`}>
              {(() => {
                const tags = semanticState.tags;
                const hasTags = tags && tags.length > 0;
                if (semanticState.pending || semanticState.failed || hasTags) {
                  return (
                    <div className="detail-tag-strip">
                      {semanticState.pending &&
                      <span className="detail-tag-chip detail-tag-chip--analysis">
                          <span className="detail-analysis-dot" />
                          分析中
                        </span>
                      }
                      {semanticState.failed && !hasTags &&
                      <span className="detail-tag-chip detail-tag-chip--failed">分析失败</span>
                      }
                    {tags.slice(0, 5).map((tag, i) =>
                      <span key={i} className="detail-tag-chip">{tag}</span>
                      )}
                    </div>);

                }
                return <span className="detail-tag-empty">暂无标签</span>;
              })()}
            </div>
            }
          {!isVideo && showAILabels && photoAILabelMap[photoMetas?.[overallIndex]?.id] && (() => {
              const label = photoAILabelMap[photoMetas?.[overallIndex]?.id];
              const score = getPhotoAiScore(photoMetas?.[overallIndex]);
              return (
                <div className="detail-photo-chip detail-photo-chip--floating" style={{ right: 8, top: 8, color: getAISelectionColor(label) }}>
                {getAISelectionLabel(label)}{score !== null ? ` ${score}` : ''}
              </div>);

            })()}
          {(() => {
              const pid = photoMetas?.[overallIndex]?.id;
              if (isVideo || !pid) return null;
              const hasRecommend = (photoTagsMap[pid] || []).includes('推荐');
              if (!hasRecommend) return null;
              return (
                <div className="detail-photo-chip detail-photo-chip--floating" style={{ right: 8, top: showAILabels && photoAILabelMap[pid] ? 40 : 8 }}>
                推荐
              </div>);

            })()}
        </div>
      </div>
    </div>);

  }, [galleryCaptionId, title, handlePhotoDragStart, handlePhotoDragEnd, handleImageLoad, deleteMode, photoMetas, images, hoveredPhotoIdx, photoTagsMap, showAILabels, photoAILabelMap, selectedMap, toggleSelect, project, initialProject, openViewerAt, detailImageReadyMap, imageRatios, galleryMode, searchKeywordTrimmed, highlightedPhotoId, getPhotoSemanticState, getAdjustmentForPhoto, uploadTimelineSections]);

  return (
    <div className="detail-page">
      {canUploadPhotos ?
      <input
        id="project-file-input"
        ref={fileInputRef}
        style={{ position: 'fixed', width: 1, height: 1, opacity: 0, pointerEvents: 'none', left: -1, top: -1 }}
        type="file"
        accept={isMobile ? MOBILE_MEDIA_ACCEPT : DESKTOP_MEDIA_ACCEPT}
        multiple
        tabIndex={-1}
        onChange={(e) => {
          handleFilesSelected(e.target.files);
          try {e.target.value = '';} catch (err) {}
        }}
        aria-hidden="true" /> :

      null}

      {detailSearchVisible ?
      <div className="detail-header detail-header--search-only">
          <div className="detail-header-inner">
            <SearchScopeHeading title={searchKeywordTrimmed || '当前相册内检索'}
              description={searchKeywordTrimmed ? '当前相册内检索' : undefined} />
            {!onFocusHeaderSearch && <div className="detail-search-row">
              <Input
              className="detail-search-input"
              value={searchKeyword}
              onChange={(v) => {setSearchPage(1);setSearchRelated(false);setSearchKeyword(v);}}
              placeholder="描述画面、人物或质量要求"
              prefix={<IconSearch />}
              showClear />
            
              <Button
              className="detail-search-close"
              icon={<IconClose />}
              theme="borderless"
              onClick={() => {
                if (searchKeywordTrimmed) setSearchKeyword('');
                setSearchOpen(false);
              }}
              aria-label="收起搜索"
              title="收起搜索" />
            
            </div>}
            <SearchCriteria search={searchMeta} />
            <SearchFeedback search={searchMeta} loading={searching}
          phase={searchPhase} found={images.length}
          onRefresh={() => {setSearchPage(1);setSearchRefresh((value) => value + 1);}}
          onRelated={() => {setSearchPage(1);setSearchRelated(true);}} onStrict={() => {setSearchPage(1);setSearchRelated(false);}} />
            <SearchFailure error={searchError} onRetry={() => {
              if (searchError.scopeChanged) setSearchPage(1);
              setSearchRefresh(value => value + 1);
            }} />
          </div>
        </div> :
      null}

      <AlbumActionBar variant="adaptive-album" selecting={deleteMode} selectedCount={selectedCount} onSelect={toggleDeleteMode}
      inactive={uploadMode || editVisible}
      onDelete={canDeletePhotos ? confirmDelete : undefined}
      deleteDisabled={deletingPhotos || !canDeletePhotos || !canDeleteSelection}
      onFunctions={() => setActionSheetOpen(true)} functionsOpen={actionSheetOpen}
      dragActive={!isMobile && dragActive} hovered={uploadHover} primaryDisabled={!canUploadPhotos}
      primaryLabel={!canUploadPhotos ? '上传不可用' : stagingFiles?.length ? `${stagingFiles.length} 个待上传` : '上传照片或视频'}
      primaryHint={!isMobile && dragActive ? '松开上传' : '上传'} primaryProps={canUploadPhotos ? {
        ref: uploadDockRef,
        onClick: openUploadPicker,
        title: stagingFiles?.length ? `${stagingFiles.length} 个待上传` : isMobile ? '选择照片或视频' : '点击或拖入照片/视频',
        onMouseEnter: () => setUploadHover(true),
        onMouseLeave: () => setUploadHover(false),
        onDragOver: isMobile ? undefined : (e) => {
          if (!isExternalFileDrag(e.dataTransfer)) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          setDragActive(true);
        },
        onDragEnter: isMobile ? undefined : (e) => {
          if (!isExternalFileDrag(e.dataTransfer)) return;
          e.preventDefault();
          setDragActive(true);
        },
        onDragLeave: isMobile ? undefined : (e) => {
          e.preventDefault();
          setDragActive(false);
        },
        onDrop: isMobile ? undefined : (e) => {
          e.preventDefault();
          setDragActive(false);
          if (isExternalFileDrag(e.dataTransfer)) handleFilesSelected(e.dataTransfer.files);
        }
      } : {}} />

      {actionSheetOpen ?
      <button
        type="button"
        className="detail-actions-backdrop"
        onClick={() => setActionSheetOpen(false)}
        aria-label="关闭相册操作" /> :

      null}

      <div className={`detail-actions-sheet${actionSheetOpen ? ' is-open' : ''}`} role="dialog" aria-modal="true" aria-hidden={!actionSheetOpen}>
        <div className="detail-actions-grip" />
        <div className="detail-actions-head">
          <div>
            <div className="detail-actions-title">相册操作</div>
            <div className="detail-actions-subtitle">{compactCountText}</div>
          </div>
          <Button
            className="detail-sheet-close"
            icon={<IconClose />}
            theme="borderless"
            onClick={() => setActionSheetOpen(false)}
            aria-label="关闭" />
          
        </div>

        <div className={`detail-media-filter${currentUser?.id && !readOnly ? ' has-owner-filter' : ''}`} role="group" aria-label="媒体类型筛选">
          {mediaFilterOptions.map((option) =>
          <button
            key={option.key}
            type="button"
            className={`detail-media-filter-btn${mediaFilter === option.key ? ' is-active' : ''}`}
            onClick={() => {
              setMediaFilter(option.key);
              setActionSheetOpen(false);
            }}
            aria-pressed={mediaFilter === option.key}>
            
              <span>{option.label}</span>
              <strong>{option.count}</strong>
            </button>
          )}
          {currentUser?.id && !readOnly ?
          <label className="detail-media-owner-filter">
              <span>只看我上传的</span>
              <strong>{ownUploadCount}</strong>
              <input type="checkbox" checked={onlyOwnUploads} onChange={toggleOwnUploadFilter} aria-label="只看我上传的" />
              <span className="detail-media-owner-switch" aria-hidden="true" />
            </label> :
          null}
        </div>

        <div className="detail-actions-grid">
          {onShareAlbum && shareUnitId && Number(resolvedProject?.unitId) === Number(shareUnitId) ?
          <Button
            className="detail-action-tile"
            theme="borderless"
            onClick={() => {
              setActionSheetOpen(false);
              onShareAlbum({ id: Number(projectId), title, unitId: Number(shareUnitId) });
            }}
            aria-label="分享当前相册">
            
              <span className="detail-action-icon is-accent-teal" aria-hidden="true"><IconShare /></span>
              <span className="detail-action-copy">
                <span className="detail-action-title">分享相册</span>
                <span className="detail-action-desc">部门或公开链接</span>
              </span>
            </Button> :
          null}
          {canUploadPhotos ?
          <Button
            className="detail-action-tile"
            theme="borderless"
            onClick={() => {
              setActionSheetOpen(false);
              setExternalImportVisible(true);
            }}
            aria-label="从外部链接转存照片">
            
              <span className="detail-action-icon is-accent-teal" aria-hidden="true"><IconDownload /></span>
              <span className="detail-action-copy">
                <span className="detail-action-title">链接转存</span>
                <span className="detail-action-desc">从外部相册导入</span>
              </span>
            </Button> :
          null}
          <Button
            className="detail-action-tile"
            theme="borderless"
            onClick={() => {
              handleGalleryModeChange(galleryMode === 'grid' ? 'masonry' : 'grid');
              setActionSheetOpen(false);
            }}
            aria-label="切换照片布局">
            
            <span className="detail-action-icon is-accent-slate" aria-hidden="true">{galleryMode === 'grid' ? <IconMasonryView /> : <IconGridView />}</span>
            <span className="detail-action-copy">
              <span className="detail-action-title">{galleryMode === 'grid' ? '瀑布流' : '网格'}</span>
              <span className="detail-action-desc">切换排列</span>
            </span>
          </Button>

          <Button
            className={`detail-action-tile${showAILabels ? ' is-active' : ''}`}
            theme="borderless"
            onClick={() => {
              toggleAILabels();
              setActionSheetOpen(false);
            }}
            aria-label="AI 选片">
            
            <span className="detail-action-icon is-accent-violet" aria-hidden="true"><IconSparkleAI /></span>
            <span className="detail-action-copy">
              <span className="detail-action-title">AI 选片</span>
              <span className="detail-action-desc">{aiSelectionStats.total ? `推荐 ${aiSelectionStats.recommended} / 中等 ${aiSelectionStats.medium} / 不推荐 ${aiSelectionStats.rejected}` : '等待分析结果'}</span>
            </span>
          </Button>

          <Button
            className="detail-action-tile"
            theme="borderless"
            onClick={() => {
              setActionSheetOpen(false);
              openSimilarityModal();
            }}
            aria-label="查看相似照片">
            
            <span className="detail-action-icon is-accent-teal" aria-hidden="true"><IconSimilarStack /></span>
            <span className="detail-action-copy">
              <span className="detail-action-title">相似照片</span>
              <span className="detail-action-desc">成组查看</span>
            </span>
          </Button>

          <Button
            className="detail-action-tile"
            theme="borderless"
            onClick={() => {
              setActionSheetOpen(false);
              setFindMeOpen(true);
            }}
            aria-label="拍照找我">
            
            <span className="detail-action-icon is-accent-violet" aria-hidden="true"><IconFaceScan /></span>
            <span className="detail-action-copy">
              <span className="detail-action-title">拍照找我</span>
              <span className="detail-action-desc">自拍一张，找出有你的照片</span>
            </span>
          </Button>

          <Button
            className={`detail-action-tile${detailSearchVisible ? ' is-active' : ''}`}
            theme="borderless"
            onClick={() => {
              setActionSheetOpen(false);
              if (onFocusHeaderSearch) onFocusHeaderSearch();
              else setSearchOpen(true);
            }}
            aria-label="搜索照片">
            
            <span className="detail-action-icon is-accent-blue" aria-hidden="true"><IconSearch /></span>
            <span className="detail-action-copy">
              <span className="detail-action-title">搜索</span>
              <span className="detail-action-desc">{searchKeywordTrimmed ? `${images.length} 张结果` : '照片/标签/人'}</span>
            </span>
          </Button>

          {canUpdateProject && <IfCan perms={['projects.update']}>
            <Button
              className="detail-action-tile"
              theme="borderless"
              onClick={() => {
                setActionSheetOpen(false);
                openEdit();
              }}
              aria-label="修改相册信息">
              
              <span className="detail-action-icon is-accent-amber" aria-hidden="true"><IconInfoEdit /></span>
              <span className="detail-action-copy">
                <span className="detail-action-title">修改信息</span>
                <span className="detail-action-desc">标题/日期/标签</span>
              </span>
            </Button>
          </IfCan>}
          {canUpdateProject && <IfCan perms={['projects.update']}>
            <Button
              className="detail-action-tile"
              theme="borderless"
              onClick={() => {
                setActionSheetOpen(false);
                setTimelineEditVisible(true);
              }}
              aria-label="编辑时间线环节">
              
              <span className="detail-action-icon is-accent-green" aria-hidden="true"><IconTimelineFlow /></span>
              <span className="detail-action-copy">
                <span className="detail-action-title">编辑时间线</span>
                <span className="detail-action-desc">环节增删/排序/命名</span>
              </span>
            </Button>
          </IfCan>}
        </div>

        {description || tags && tags.length > 0 || startText || createdText || date ?
        <div className="detail-actions-info">
            {startText || createdText || date ?
          <div className="detail-actions-info-row">
                {startText ? <span>开始 {startText}</span> : null}
                {createdText ? <span>创建 {createdText}</span> : null}
                {!startText && !createdText && date ? <span>{date}</span> : null}
              </div> :
          null}
            {description ? <p>{description}</p> : null}
            {tags && tags.length > 0 ?
          <div className="detail-actions-tags">
                {tags.map((t, idx) =>
            <Tag key={idx} size="small" type="light" color="grey">
                    {t}
                  </Tag>
            )}
              </div> :
          null}
          </div> :
        null}
      </div>

      {originLabel ?
      <div className="detail-copy-origin" aria-label="相册来源">
          <span>来自 {originLabel}</span>
          {latestShare.sharedByName ? <span>分享人 {latestShare.sharedByName}</span> : null}
        </div> :
      null}

      {!readOnly ?
      <ExternalImportStatus
        projectId={projectId}
        loading={loading}
        initialPhotoCursor={importedPhotoCursor}
        refreshKey={externalImportRefreshKey}
        onPhotos={appendImportedPhotos}
        onSections={mergeImportedSections}
        onSourceTitle={applyImportedSourceTitle} /> :

      null}

      <div
        className={`detail-gallery ${searchKeywordTrimmed ? 'detail-gallery--search' : ''} ${galleryMode === 'masonry' && !searchKeywordTrimmed ? 'detail-gallery--masonry' : 'detail-gallery--grid'} ${useTimelineGallery ? 'detail-gallery--timeline' : ''} ${isGalleryPreparing ? 'is-preparing' : ''}`}
        ref={galleryRef}>
        
        {loading &&
        <div className="detail-loading-state">
            <HexLoader size={60} className="detail-loading-mark" />
            <div className="detail-loading-title">正在加载相册</div>
            <div className="detail-loading-subtitle">照片马上出现</div>
          </div>
        }

        {!loading && error &&
        <div style={{ width: '100%', display: 'flex', justifyContent: 'center', padding: '60px 0' }}>
            <Text type="danger">{error}</Text>
          </div>
        }

        {!loading && !error && images.length === 0 && searching ? <SearchSkeleton square /> : null}
        {!loading && !error && !searching && !searchError && !images.length &&
          (searchKeywordTrimmed ? <SearchEmpty search={searchMeta} /> : <Empty description="该项目暂无图片" />)}

        {!loading && !error && images.length > 0 && mediaFilteredIndexes.length === 0 &&
        <div style={{ width: '100%', display: 'flex', justifyContent: 'center', padding: '60px 0' }}>
            <Empty description={onlyOwnUploads ? mediaFilter === 'all' ? '你还没有在这个相册上传照片或视频' : `没有你上传的${mediaFilterLabel}` :
          mediaFilter === 'video' ? '当前相册暂无视频' : '当前相册暂无照片'} />
          </div>
        }

        {isGalleryPreparing && (
        galleryMode === 'masonry' ?
        <div className="detail-masonry-columns detail-masonry-columns--placeholder" style={{ '--masonry-cols': masonryColumns }}>
              {masonryBuckets.map((bucket, colIdx) =>
          <div className="detail-masonry-column" key={`masonry-placeholder-col-${colIdx}`}>
                  {bucket.map(({ src, idx }) =>
            <div className="detail-photo-item detail-photo-item--skeleton" key={`masonry-placeholder-${idx}`}>
                      <div className="detail-photo detail-photo--skeleton" style={{ aspectRatio: `${imageRatios[src] || 1.5}` }} />
                    </div>
            )}
                </div>
          )}
            </div> :

        visiblePhotoItems.map(({ src, idx }) =>
        <div className="detail-photo-item detail-photo-item--skeleton" key={`grid-placeholder-${idx}`}>
                <div className="detail-photo detail-photo--skeleton" />
              </div>
        ))

        }

        {!loading && !error && galleryPrepared && (
        useTimelineGallery ?
        <div className={`detail-timeline-layout${railWide ? ' is-rail-wide' : ''}`}>
              <nav ref={railRef} className={`detail-timeline-rail${photoDragActive || fileDragActive ? ' is-drop-mode' : ''}${railExpanded ? ' is-expanded-full' : ''}`} data-file-drop-zone="1" aria-label="时间轴快速导航">
                <span className="detail-timeline-rail-line" aria-hidden="true" />
                {photoDragActive || fileDragActive ?
            <span className="detail-timeline-rail-hint">{fileDragActive ? '松手上传到环节' : '松手移入环节'}</span> :
            null}
                {timelineGalleryGroups.map((group) => {
              const railKey = group.key || group.id || group.name;
              return (
                <a
                  key={`rail-${railKey}`}
                  className={`detail-timeline-rail-item${(photoDragActive || fileDragActive) && railDropKey === railKey ? ' is-drag-over' : ''}`}
                  href={`#${group.domId}`}
                  title={group.sectionTime ? `${group.name} · ${group.sectionTime}` : group.name}
                  onDragOver={(e) => {
                    if (!photoDragActive && !fileDragActive) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = fileDragActive ? 'copy' : 'move';
                    if (railDropKey !== railKey) setRailDropKey(railKey);
                  }}
                  onDragLeave={() => {
                    setRailDropKey((prev) => prev === railKey ? null : prev);
                  }}
                  onDrop={(e) => handleRailDrop(e, group)}>
                  
                    <span className="detail-timeline-rail-dot" aria-hidden="true" />
                    <span className="detail-timeline-rail-text">
                      <span>{group.name}</span>
                      {group.sectionTime ? <em>{group.sectionTime}</em> : null}
                    </span>
                    <strong>{group.items.length}</strong>
                  </a>);

            })}
                {railOverflow || railExpanded ?
            <button
              type="button"
              className="detail-timeline-rail-toggle"
              onClick={() => setRailExpanded((v) => !v)}
              aria-expanded={railExpanded}>
              
                    {railExpanded ? '收起' : `展开全部 (${timelineGalleryGroups.length})`}
                  </button> :
            null}
                {railNameTruncated || railWide ?
            <button
              type="button"
              className="detail-timeline-rail-widen"
              onClick={() => setRailWide((v) => !v)}
              title={railWide ? '收起导航宽度' : '向右展开显示完整环节名'}
              aria-label={railWide ? '收起导航宽度' : '向右展开显示完整环节名'}>
              {railWide ? '«' : '»'}</button> :
            null}
              </nav>
              <div className="detail-timeline-gallery">
                {timelineGalleryGroups.map((group) => {
              const sectionRailKey = group.key || group.id || group.name;
              const sectionSelectionIndexes = deleteMode ? getTimelineSectionSelectionIndexes(group.id) : [];
              const selectedSectionPhotoCount = sectionSelectionIndexes.filter((index) => !!selectedMap[String(index)]).length;
              const sectionAllSelected = sectionSelectionIndexes.length > 0 && selectedSectionPhotoCount === sectionSelectionIndexes.length;
              const sectionPartiallySelected = selectedSectionPhotoCount > 0 && !sectionAllSelected;
              return (
                <section
                  id={group.domId}
                  className={`detail-timeline-section${fileDragActive && railDropKey === sectionRailKey ? ' is-file-drop-over' : ''}`}
                  key={sectionRailKey}
                  data-file-drop-zone="1"
                  onDragOver={(e) => {
                    if (!fileDragActive) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'copy';
                    if (railDropKey !== sectionRailKey) setRailDropKey(sectionRailKey);
                  }}
                  onDragLeave={() => {
                    if (fileDragActive) setRailDropKey((prev) => prev === sectionRailKey ? null : prev);
                  }}
                  onDrop={(e) => {if (fileDragActive) handleDirectFileDrop(e, group.id || '');}}>
                  
                    <div className="detail-timeline-head">
                      <div className="detail-timeline-title">
                        <span>{group.name}</span>
                        {deleteMode && sectionSelectionIndexes.length ?
                      <label
                        className="detail-timeline-section-selectall"
                        title={sectionAllSelected ? `取消全选${group.name}` : `全选${group.name}`}
                        onClick={(event) => event.stopPropagation()}>
                        
                            <input
                          type="checkbox"
                          className="mamage-photo-check-input"
                          checked={sectionAllSelected}
                          ref={(node) => {if (node) node.indeterminate = sectionPartiallySelected;}}
                          onChange={() => toggleSelectTimelineSection(group.id)}
                          aria-label={`${sectionAllSelected ? '取消全选' : '全选'}${group.name}`} />
                        
                            <span className="mamage-photo-checkmark" aria-hidden="true" />
                            <span>全选</span>
                          </label> :
                      null}
                        {group.sectionTime ? <em>{group.sectionTime}</em> : null}
                      </div>
                      <span className="detail-timeline-count">{deleteMode ? sectionSelectionIndexes.length : group.items.length} 张</span>
                    </div>
                    {group.items.length ? renderTimelineGroupItems(group) :
                  <div
                    className={`detail-timeline-empty${isMobile ? ' is-mobile-upload' : photoDragActive || fileDragActive ? ' is-drop-ready' : ''}`}
                    onDragOver={(e) => {if (photoDragActive || fileDragActive) {e.preventDefault();e.dataTransfer.dropEffect = fileDragActive ? 'copy' : 'move';}}}
                    onDrop={(e) => handleRailDrop(e, group)}>
                    
                        {isMobile ? '该环节暂无照片' : fileDragActive ? '松手上传到该环节' : photoDragActive ? '松手移入该环节' : '该环节暂无照片 · 可拖拽照片移入'}
                      </div>
                  }
                  </section>);

            })}
              </div>
            </div> :
        galleryMode === 'masonry' && !searchKeywordTrimmed ?
        <div className="detail-masonry-columns" style={{ '--masonry-cols': masonryColumns }}>
              {masonryBuckets.map((bucket, colIdx) =>
          <div className="detail-masonry-column" key={`masonry-col-${colIdx}`}>
                  {bucket.map(({ src, idx }) => renderPhotoItem(src, idx))}
                </div>
          )}
            </div> :

        visiblePhotoItems.map(({ src, idx }) => renderPhotoItem(src, idx)))

        }
        {!loading && !error && galleryPrepared && hasMoreGalleryPhotos ?
        <div className="detail-gallery-more" ref={galleryMoreRef}>
            <Button type="tertiary" onClick={loadMoreGalleryPhotos}>
              加载更多{mediaFilter === 'video' ? '视频' : '照片'}（已显示 {visiblePhotoCount} / {mediaFilteredIndexes.length}）
            </Button>
          </div> :
        null}
        {searchKeywordTrimmed && !hasMoreGalleryPhotos && searchHasMore ? <div className="detail-gallery-more">
          <Button disabled={searching} loading={searching} onClick={() => setSearchPage((value) => value + 1)}
          aria-label="加载更多检索结果">加载更多检索结果{Number.isFinite(searchTotal) ? `（已检索 ${images.length} / ${searchTotal}）` : ''}</Button>
        </div> : null}
        {deleteMode ?
        <div className="detail-selection-inline is-expanded">
            <div className="detail-selection-actions">
              <Button className="detail-selection-btn detail-selection-btn--select" onClick={toggleSelectAll}>{allSelected ? '取消全选' : '全选'}</Button>
              {canUploadPhotos && <Button className="detail-selection-btn" type="tertiary"
                icon={<FolderInput size={16} />} disabled={!selectedCount} onClick={openAlbumTransfer}>转到相册</Button>}
              {canDeletePhotos && ownPhotosOnly ?
            <Button className="detail-selection-btn" onClick={selectOwnUploads} type="tertiary">仅选我上传的</Button> :
            null}
              {canPackDownload ? <Button className="detail-selection-btn detail-selection-btn--download" onClick={packDownloadSelected} type="tertiary">直接下载</Button> : null}
              {uploadTimelineSections.length > 0 ?
            <IfCan perms={['photos.edit']}>
                  <Button
                className="detail-selection-btn"
                type="tertiary"
                disabled={selectedCount <= 0 || assigningSection}
                loading={assigningSection}
                onClick={() => setMoveSectionVisible(true)}
                title={selectedCount > 0 ? `把 ${selectedCount} 张照片移入环节` : '先选择照片'}>
                
                    移入环节{selectedCount > 0 ? ` (${selectedCount})` : ''}
                  </Button>
                </IfCan> :
            null}
            </div>
          </div> :
        null}
        {albumTransfer && <AlbumPhotoTransferDialog {...albumTransfer}
          onClose={() => setAlbumTransfer(null)} onComplete={handleAlbumTransferComplete} />}

        {!isMobile && fileDragActive && canUploadPhotos ?
        <div className="detail-file-drop-overlay" aria-hidden="true">
            <div className="detail-file-drop-overlay-card">
              {useTimelineGallery ? '拖到目标环节或左侧导航，松手上传' : '松手上传到相册'}
            </div>
          </div> :
        null}

        {/* 编辑弹窗 */}
        <AlbumFormModal
          title="编辑相册"
          className="detail-edit-modal"
          visible={editVisible}
          onOk={saveEdit}
          onCancel={() => {if (!editSaving) setEditVisible(false);}}
          okText="保存"
          cancelText="取消"
          okButtonProps={{ loading: editSaving }}
          closable={!editSaving}
          maskClosable={!editSaving}
          width={560}>
          
          <div className="detail-edit-modal-body">
            <AlbumDetailsFields
              title={editTitle}
              onTitleChange={setEditTitle}
              description={editDescription}
              onDescriptionChange={setEditDescription}
              eventDate={editEventDate}
              onEventDateChange={setEditEventDate}
              tags={editTags}
              onTagsChange={setEditTags}
              showTags={canUpdateProject || canEditTags}
              disabled={editSaving} />
            
            {canDeleteProject ?
            <div className="detail-edit-danger-zone">
                <Button className="detail-edit-delete-btn" type="danger" onClick={handleDeleteProject} loading={deletingProject} disabled={deletingProject || editSaving}>删除相册</Button>
              </div> :
            null}
          </div>
        </AlbumFormModal>

        {timelineEditVisible && canUpdateProject && <AlbumTimelineEditor projectId={projectId}
          sections={uploadTimelineSections} onChange={updateTimelineRows} onRefresh={refreshAfterAlbumEdit}
          onClose={() => setTimelineEditVisible(false)} />}

        {/* 选中照片移入环节弹窗 */}
        <Modal
          title={`移入环节（已选 ${selectedCount} 张）`}
          className="detail-edit-modal"
          visible={moveSectionVisible}
          onCancel={() => setMoveSectionVisible(false)}
          footer={null}
          width={isMobile ? 'calc(100vw - 16px)' : 420}>
          
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: '52vh', overflowY: 'auto' }}>
            {uploadTimelineSections.map((section) =>
            <Button
              key={String(section.id || section.key)}
              theme="light"
              disabled={assigningSection || !section.id}
              onClick={() => handleAssignSelectedToSection(section.id)}
              style={{ justifyContent: 'flex-start', textAlign: 'left' }}>
              
                {section.name}{section.sectionTime ? `（${section.sectionTime}）` : ''}
              </Button>
            )}
            <Button
              theme="borderless"
              disabled={assigningSection}
              onClick={() => handleAssignSelectedToSection(null)}
              style={{ justifyContent: 'flex-start', textAlign: 'left' }}>
              
              移出环节（未归类）
            </Button>
          </div>
        </Modal>

        {/* 相似分组弹窗 */}
        <Modal
          title="相似照片分组"
          className="detail-sim-modal"
          visible={simModalVisible}
          onCancel={closeSimilarityModal}
          footer={null}
          size="large"
          width={isMobile ? 'calc(100vw - 16px)' : undefined}
          bodyStyle={isMobile ? { maxHeight: '72vh', overflowY: 'auto', padding: '10px 12px 12px' } : undefined}>
          
          <div className="similarity-modal-body">
            {canDeletePhotos ?
            <div className="similarity-toolbar">
                {!simDeleteMode ?
              <Button onClick={() => setSimDeleteMode(true)} type="tertiary">批量选择</Button> :

              <>
                    <Button onClick={() => {setSimDeleteMode(false);setSimSelectedMap({});}} type="tertiary">取消选择</Button>
                    <PermButton perms={['photos.delete']} onClick={confirmSimDelete} type="danger" loading={simDeleting}
                disabled={simDeleting || !simSelectedIds.length || simSelectedIds.some((id) => !canDeleteItem(simPhotos[id]))}>
                      {ownPhotosOnly ? '删除我的' : '删除'} ({simSelectedIds.length})
                    </PermButton>
                  </>
              }
              </div> :
            null}
            {simLoading ?
            <div className="similarity-state">
                <Spin tip="正在加载相似照片" />
              </div> :
            simError ?
            <div className="similarity-state">
                <Text type="danger">{simError}</Text>
                <Button onClick={loadSimGroups}>重试</Button>
              </div> :
            simGroups && simGroups.length ?
            <div className="similarity-list">
                {simGroups.map((g, gi) => {
                const deletableGroup = g.filter((id) => canDeleteItem(simPhotos[id]));
                const { topIds, lowerIds } = rankSimilarPhotos(g, simPhotos);
                return (
                  <div key={gi} className="similarity-group">
                    <div className="similarity-group-head">
                      <span>相似组 {gi + 1}</span>
                      <span className="similarity-group-head-side">
                        <span className="similarity-group-count">{g.length} 张照片</span>
                        {canDeletePhotos && simDeleteMode && deletableGroup.some(id => lowerIds.has(String(id))) ?
                        <button
                          type="button"
                          className="similarity-group-selectall similarity-group-keepbest"
                          title="选择本组中评分较低、尚未加推荐标记且有权删除的照片"
                          onClick={() => selectLowerScoredPhotos(g, lowerIds)}>
                          
                            选择较低分
                          </button> :
                        null}
                        {canDeletePhotos && simDeleteMode && deletableGroup.length > 0 ?
                        <button
                          type="button"
                          className="similarity-group-selectall"
                          onClick={() => toggleSimSelectGroup(deletableGroup)}>
                          
                            {deletableGroup.every((id) => simSelectedMap[String(id)]) ? '取消全选' : ownPhotosOnly ? '全选我的' : '全选本组'}
                          </button> :
                        null}
                      </span>
                    </div>
                    <div className="similarity-group-images">
                      {g.map(id => <SimilarPhotoCard key={id} id={id} photo={simPhotos[id]}
                        albumUrl={buildPhotoFocusUrl(projectId, id, {demo:readOnly})}
                        best={topIds.has(String(id))} tied={topIds.size > 1}
                        selectable={canDeletePhotos && canDeleteItem(simPhotos[id])} selecting={simDeleteMode}
                        selected={Boolean(simSelectedMap[String(id)])} deleting={simDeleting}
                        onToggle={toggleSimSelect} onDelete={confirmSimDeleteOne}
                        onOpen={(event, thumb) => {
                          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                          const index = photoMetasRef.current.findIndex(photo => getPhotoRecordId(photo) === String(id));
                          if (index < 0) return;
                          event.preventDefault();
                          closeSimilarityModal();
                          openViewerAt(index, thumb);
                        }} />)}
                    </div>
                  </div>);

              })}
              </div> :

            <div className="similarity-state">
                <Empty description="未发现相似分组" />
              </div>
            }
          </div>
        </Modal>

        <ExternalImportModal
          visible={externalImportVisible}
          onClose={() => setExternalImportVisible(false)}
          projectId={projectId}
          onStarted={() => setExternalImportRefreshKey((value) => value + 1)} />
        

        <AlbumFormModal
          title="上传照片与视频"
          presentation="dock"
          originRef={uploadDockRef}
          visible={uploadMode}
          onOk={confirmUpload}
          onCancel={uploading ? () => Toast.warning('正在上传，请等待完成') : cancelUpload}
          okButtonProps={{
            loading: uploading,
            disabled: !stagingFiles.length || uploadTimelineEnabled && uploadTimelineSections.length && hasUnassignedStagedFiles
          }}
          footer={review.length && !stagingFiles.length ? <Button type="primary" disabled={uploading} onClick={cancelUpload}>完成</Button> : undefined}
          okText="确认上传"
          cancelText="取消"
          closable={!uploading}
          width={isMobile ? 'calc(100vw - 12px)' : 720}
          className="detail-upload-modal">
          
          <div className={`detail-upload-body${isMobile ? ' is-mobile-upload' : ''}`}>
            {uploadTimelineEnabled && uploadTimelineSections.length ?
            <div className="detail-upload-timeline-panel">
                <div className="detail-upload-timeline-title">选择上传环节</div>
                <div className="detail-upload-timeline" role="radiogroup" aria-label="上传环节">
                  <div className="detail-upload-timeline-track" aria-hidden="true" />
                  {uploadTimelineSections.map((section, index) => {
                  const sectionId = String(section.id || '');
                  const active = sectionId === String(selectedUploadSectionId || '');
                  const stagedCount = stagingCountBySectionId.get(sectionId) || 0;
                  return (
                    <button
                      key={section.key || sectionId}
                      type="button"
                      disabled={uploading}
                      className={`detail-upload-timeline-node ${index % 2 ? 'is-lower' : 'is-upper'}${active ? ' is-active' : ''}`}
                      onClick={() => setSelectedUploadSectionId(sectionId)}
                      role="radio"
                      aria-checked={active}>
                      
                        <span className="detail-upload-node-dot" aria-hidden="true" />
                        <span className="detail-upload-node-label">{section.name || '未命名环节'}</span>
                        {section.sectionTime ? <span className="detail-upload-node-time">{section.sectionTime}</span> : null}
                        {stagedCount ? <span className="detail-upload-node-count">{stagedCount}</span> : null}
                      </button>);

                })}
                </div>
                <div className="detail-upload-current-hint">
                  {selectedUploadSection ? `请上传「${selectedUploadSection.name}」环节照片或视频` : '请选择要上传的环节'}
                </div>
              </div> :
            null}

            {!uploading ? <button
              type="button"
              className={isMobile ? 'detail-upload-picker' : `detail-upload-dropzone${dragActive ? ' is-drag-active' : ''}`}
              onClick={() => {
                if (uploadTimelineEnabled && uploadTimelineSections.length && !selectedUploadSectionId) {
                  Toast.warning('请先选择要上传的环节');
                  return;
                }
                if (fileInputRef.current) fileInputRef.current.click();
              }}
              onDragOver={isMobile ? undefined : (e) => {
                if (!isExternalFileDrag(e.dataTransfer)) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                setDragActive(true);
              }}
              onDragEnter={isMobile ? undefined : (e) => {
                if (!isExternalFileDrag(e.dataTransfer)) return;
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={isMobile ? undefined : (e) => {
                e.preventDefault();
                setDragActive(false);
              }}
              onDrop={isMobile ? undefined : (e) => {
                e.preventDefault();
                setDragActive(false);
                if (isExternalFileDrag(e.dataTransfer)) handleFilesSelected(e.dataTransfer.files, selectedUploadSectionId);
              }}>
              
              <IconPlus />
              <span>
                {uploadTimelineEnabled && uploadTimelineSections.length ?
                selectedUploadSection ? `为「${selectedUploadSection.name}」添加照片/视频` : '请选择环节后上传' :
                stagingFiles.length ? `继续添加（${stagingFiles.length} 个）` : isMobile ? '选择照片或视频' : '选择或拖入照片/视频'}
              </span>
            </button> : null}

            <UploadProgressSummary progress={uploadProgress} />
            <UploadReviewNotice files={review} projectId={projectId} />

            <div className="detail-upload-section-groups">
              {stagedUploadGroups.map((group) =>
              <section
                key={group.key}
                className={`detail-upload-section-group${group.active ? ' is-active' : ''}`}
                onDragOver={isMobile ? undefined : (e) => {
                  if (!isExternalFileDrag(e.dataTransfer)) return;
                  e.preventDefault();
                  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
                }}
                onDrop={isMobile ? undefined : (e) => {
                  e.preventDefault();
                  if (!isExternalFileDrag(e.dataTransfer)) return;
                  if (uploading) {Toast.warning('正在上传，请等待完成');return;}
                  if (e.dataTransfer && e.dataTransfer.files) handleFilesSelected(e.dataTransfer.files, group.sectionId);
                  // 拖到明确环节=明确上传意图：空闲时暂存落定后自动开始，无需再点「确认上传」
                  if (!uploading) setAutoUploadTicket((t) => t + 1);
                }}>
                
                  <div className="detail-upload-section-head">
                    <div className="detail-upload-section-title">
                      <span>{group.name}</span>
                      {group.sectionTime ? <em>{group.sectionTime}</em> : null}
                    </div>
                    <span className="detail-upload-section-count">{group.items.length} 个</span>
                  </div>
                  {group.items.length ?
                <div className="detail-upload-preview-grid">
                      {group.items.map(item => <StagedMediaPreview key={item.key} item={item} prefix="detail-upload-preview"
                        sections={stagedSectionOptions} unassignedLabel="未选择环节" disabled={uploading} progress={uploadProgress?.items?.[item.key]}
                        onRemove={key => { remove(key); setUploadProgress(null); }} onAssign={assign} onPreviewError={previewFailed} />)}
                    </div> :

                <div className="detail-upload-section-empty">{isMobile ? '暂无媒体' : '暂无媒体，可直接拖入这一环节'}</div>
                }
                </section>
              )}
              {!stagedUploadGroups.length ?
              <div className="detail-upload-section-empty">请选择照片或视频后上传</div> :
              null}
            </div>
          </div>
        </AlbumFormModal>

        <Modal
          title="人物信息"
          className="person-sheet-modal"
          visible={facePersonVisible}
          onCancel={closeFacePersonModal}
          closable={!faceSplitSubmitting}
          footer={null}
          zIndex={10050}
          width={isMobile ? 'calc(100vw - 12px)' : 760}
          bodyStyle={{ maxHeight: isMobile ? '72vh' : '70vh', overflowY: 'auto' }}>
          
          {facePersonLoading ?
          <div className="person-sheet-progress" role="status"><span aria-hidden="true" />正在读取人物资料…</div> :
          null}

          {facePersonNameConflict?.candidates ?
          <FaceLabelChoice key={facePersonNameConflict.name} name={facePersonNameConflict.name} candidates={facePersonNameConflict.candidates}
            error={facePersonError} saving={facePersonSaving} onConfirm={saveFacePersonName} /> :
          facePersonError ?
          <div className="person-sheet-error">
              <Text type="danger">{facePersonError}</Text>
              {facePersonData?.readFailed && <Button size="small" theme="light"
                onClick={() => openFacePersonModal(facePersonData.sourceFace)}>重新读取</Button>}
              {facePersonNameConflict && canSplitFacePerson && facePersonData?.personId && !faceMergeVisible ?
            <Button size="small" theme="light" onClick={() => {resetFaceSplitState();setFaceMergeVisible(true);}}>查找同名人物</Button> :
            facePersonNameConflict && !canSplitFacePerson ?
            <span>如需合并，请联系有合并权限的管理员。</span> :
            null}
            </div> :
          null}

          {facePersonData ?
          (() => {
            const relatedPhotos = Array.isArray(facePersonData.relatedPhotos) ? facePersonData.relatedPhotos : [];
            const heroPhoto = facePersonHeroPhoto || relatedPhotos[0] || null;
            // 主图优先用服务端裁好的头像(data URI)：直接铺满，无需下原图、无需 CSS 缩放定位 → 秒开不卡。
            // 没有(旧数据/裁剪失败)才回退老路径：缩略图优先，再退原图。
            const avatarSrc = facePersonData.avatarDataUrl || '';
            const heroSrc = avatarSrc || (heroPhoto ? heroPhoto.thumbUrl || heroPhoto.url || '' : '');
            const heroImgStyle = avatarSrc ?
            { width: '100%', height: '100%', objectFit: 'cover' } :
            getFaceHeroImageStyle(facePersonData, heroPhoto);

            return (
              <div className="person-sheet">
                  <div className="person-sheet-hero">
                    <div className="person-sheet-avatar">
                      {heroSrc ?
                    <img src={heroSrc} alt={facePersonData.displayName} style={heroImgStyle} loading="lazy" decoding="async" /> :

                    <div className="person-sheet-avatar-empty">无头像</div>
                    }
                    </div>
                    <div className="person-sheet-meta">
                      <div className="person-sheet-name-row">
                        <Tag size="large" type="solid" color="blue">
                          {facePersonData.displayName}
                        </Tag>
                        {facePersonData.personId ?
                      <Tag size="small" type="light" color="grey">人物ID: {facePersonData.personId}</Tag> :
                      null}
                        {facePersonData.faceId ?
                      <Tag size="small" type="light" color="grey">人脸ID: {facePersonData.faceId}</Tag> :
                      null}
                      </div>

                      {facePersonData.reviewReason && <div className="person-sheet-desc">待核对 · {facePersonData.reviewReason}</div>}
                      {facePersonData.description ?
                    <div className="person-sheet-desc">{facePersonData.description}</div> :
                    null}

                      {facePersonData.personId && <div className="person-sheet-stats">当前可见的关联照片 · {facePersonLoading ? '读取中…' : facePersonError && !facePersonData.photoTotalKnown ? '暂不可用' : facePersonData.photoTotal}</div>}

                      <div className="person-sheet-edit-row">
                        <Input
                        value={facePersonEditName}
                        onChange={(v) => {
                          setFacePersonEditName(v);
                          if (facePersonNameConflict) {setFacePersonNameConflict(null);setFacePersonError('');}
                        }}
                        placeholder={facePersonData.personId ? '输入人物姓名' : '输入姓名并绑定到该人脸'}
                        disabled={!canEditFacePersonName || facePersonSaving || facePersonLoading || facePersonData.readFailed}
                        maxLength={80}
                        style={{ flex: 1 }} />
                      
                        <Button
                        theme="solid"
                        type="primary"
                        onClick={() => saveFacePersonName()}
                        loading={facePersonSaving}
                        disabled={!canEditFacePersonName || facePersonSaving || facePersonLoading || facePersonData.readFailed
                          || !facePersonEditName.trim() || facePersonEditName.trim() === facePersonData.personName}>
                        
                          保存姓名
                        </Button>
                      </div>
                      {!canEditFacePersonName ?
                    <Text type="tertiary" size="small">你没有人物档案维护权限</Text> :
                    null}
                    </div>
                  </div>

                  {!faceSplitMode && !faceMergeVisible && canSplitFacePerson && !facePersonLoading && !facePersonData.readFailed && facePersonData.personId ?
                <div className="person-sheet-face-actions">
                      <Button size="small" theme="light" onClick={() => {setFacePersonNameConflict(null);setFaceMergeVisible(true);}}>合并人物</Button>
                      {facePersonData.photoTotal >= 2 ?
                  <Button size="small" theme="light" onClick={startFaceSplit} loading={faceSplitLoading}>拆分人物</Button> :
                  null}
                    </div> :
                null}

                  {faceMergeVisible && facePersonData.personId ?
                <FacePersonMerge currentPerson={facePersonData} initialQuery={facePersonNameConflict?.name || ''} onCancel={() => setFaceMergeVisible(false)} onMerged={result => handleFacePersonsMerged(result, profileRequest)} onProfileSaved={handlePersonProfileSaved} /> :
                null}

                  {faceSplitMode === 'select' ?
                <div className="person-split">
                      <div className="person-split-head">
                        <div className="person-split-title">系统认错人了？</div>
                        <div className="person-split-sub">
                          点选不属于「{facePersonData.displayName || `人物#${facePersonData.personId}`}」的脸（可多选），预览中会建议本人物下相似的人脸一起拆出，由你确认后保存
                        </div>
                      </div>
                      {faceSplitError ?
                  <div className="person-split-error"><Text type="danger">{faceSplitError}</Text></div> :
                  null}
                      {faceSplitLoading ?
                  <div className="person-split-loading"><Text type="tertiary">正在整理该人物的人脸…</Text></div> :

                  <>
                          <div className="person-split-grid">
                            {faceSplitFaces.map(face => <SplitFaceButton key={face.faceId} face={face} mode="seed"
                              selected={faceSplitSeedIds.has(String(face.faceId))} onToggle={toggleFaceSplitSeed} disabled={faceSplitPreviewing} />)}
                            {!faceSplitFaces.length && (faceSplitError
                              ? <Button size="small" onClick={startFaceSplit}>重新读取人脸</Button>
                              : <Text type="tertiary">该人物暂无人脸数据</Text>)}
                          </div>
                          {faceSplitHasMore ?
                    <div className="person-split-more">
                              <Button size="small" theme="borderless" loading={faceSplitLoadingMore} disabled={faceSplitPreviewing} onClick={loadMoreFaceSplitFaces}>
                                加载更多（已显示 {faceSplitFaces.length}/{faceSplitTotal}）
                              </Button>
                            </div> :
                    null}
                        </>
                  }
                      <div className="person-split-actions">
                        <Text type="tertiary" size="small">已选 {faceSplitSeedIds.size} 张</Text>
                        <div className="person-split-actions-btns">
                          <Button size="small" theme="borderless" onClick={resetFaceSplitState}>取消</Button>
                          <Button
                        size="small"
                        theme="solid"
                        type="warning"
                        disabled={!faceSplitSeedIds.size || faceSplitLoadingMore}
                        loading={faceSplitPreviewing}
                        onClick={runFaceSplitPreview}>
                        
                            智能拆分预览
                          </Button>
                        </div>
                      </div>
                    </div> :
                null}

                  {faceSplitMode === 'preview' && faceSplitPreview ? (() => {
                  const allSplitFaces = [
                  ...(faceSplitPreview.moveFaces || []),
                  ...(faceSplitPreview.keepFaces || []),
                  ...(faceSplitPreview.undecidedFaces || [])];

                  const seenFaceIds = new Set();
                  const uniqueSplitFaces = allSplitFaces.filter((f) => {
                    const fid = String(f?.faceId || '');
                    if (!fid || seenFaceIds.has(fid)) return false;
                    seenFaceIds.add(fid);
                    return true;
                  });
                  const undecidedIds = new Set((faceSplitPreview.undecidedFaces || []).map((f) => String(f?.faceId || '')));
                  const seedBadgeIds = faceSplitSeedIds;
                  const moveList = uniqueSplitFaces.filter((f) => faceSplitMoveIds.has(String(f.faceId)));
                  const keepList = uniqueSplitFaces.filter((f) => !faceSplitMoveIds.has(String(f.faceId)));
                  const totalFaces = Number(faceSplitPreview.stats?.totalFaces) || uniqueSplitFaces.length;
                  return (
                    <div className="person-split">
                        <div className="person-split-head">
                          <div className="person-split-title">拆分预览</div>
                          <div className="person-split-sub">
                            {faceSplitPreview.stats?.visibleTotal > totalFaces && <div>本次预览 {totalFaces} 张，另有 {faceSplitPreview.stats.visibleTotal - totalFaces} 张保留原归属。</div>}
                            拆出 {moveList.length} 张 · 保留 {Math.max(0, totalFaces - moveList.length)} 张 · 点头像可调整分组
                          </div>
                        </div>
                        {faceSplitError ?
                      <div className="person-split-error"><Text type="danger">{faceSplitError}</Text></div> :
                      null}
                        <div className="person-split-group">
                          <div className="person-split-group-title">拆出成新人物（{moveList.length}）</div>
                          <div className="person-split-grid">
                            {moveList.map(face => <SplitFaceButton key={face.faceId} face={face} mode="move"
                              selected badge={seedBadgeIds.has(String(face.faceId)) ? '种子' : null} onToggle={toggleFaceSplitMove} disabled={faceSplitConfirming || faceSplitSubmitting} />)}
                            {!moveList.length ? <Text type="tertiary">没有要拆出的脸</Text> : null}
                          </div>
                        </div>
                        <div className="person-split-group">
                          <div className="person-split-group-title">保留给「{facePersonData.displayName || `人物#${facePersonData.personId}`}」（{keepList.length}）</div>
                          <div className="person-split-grid">
                            {keepList.map(face => <SplitFaceButton key={face.faceId} face={face} mode="keep"
                              badge={undecidedIds.has(String(face.faceId)) ? '拿不准' : null} onToggle={toggleFaceSplitMove} disabled={faceSplitConfirming || faceSplitSubmitting} />)}
                          </div>
                        </div>
                        <div className="person-split-name">
                          <Input
                          value={faceSplitNewName}
                          disabled={faceSplitConfirming || faceSplitSubmitting}
                          onChange={(v) => setFaceSplitNewName(v)}
                          placeholder="新人物姓名（可选，可稍后再改）"
                          maxLength={80} />
                        
                        </div>
                        {faceSplitConfirming ?
                      <div className="person-split-confirm" role="alertdialog" aria-label="确认拆分"
                      aria-describedby="person-split-confirm-description" tabIndex={-1} ref={faceSplitConfirmRef}>
                            <strong>确认拆分</strong>
                            <p id="person-split-confirm-description">从「{facePersonData.displayName || `人物#${facePersonData.personId}`}」拆出 {moveList.length} 张脸到{faceSplitNewName.trim() ? `「${faceSplitNewName.trim()}」` : '新人物'}，原人物保留 {Math.max(0, (Number(faceSplitPreview.stats?.visibleTotal) || totalFaces) - moveList.length)} 张。不会删除照片。</p>
                            <div className="person-split-actions-btns">
                              <Button size="small" theme="borderless" disabled={faceSplitSubmitting}
                          onClick={() => setFaceSplitConfirming(false)}>返回检查</Button>
                              <Button size="small" theme="solid" type="danger" loading={faceSplitSubmitting}
                          onClick={confirmFaceSplit}>确认并保存</Button>
                            </div>
                          </div> :
                      <div className="person-split-actions">
                          <Text type="tertiary" size="small">确认后保存本次分组，拿不准的人脸可继续手动调整</Text>
                          <div className="person-split-actions-btns">
                            <Button size="small" theme="borderless" onClick={() => setFaceSplitMode('select')}>返回重选</Button>
                            <Button
                            size="small"
                            theme="solid"
                            type="danger"
                            disabled={!faceSplitMoveIds.size}
                            loading={faceSplitSubmitting}
                            onClick={confirmFaceSplit}>
                            
                              确认拆分
                            </Button>
                          </div>
                        </div>}
                      </div>);

                })() : null}

                  {!faceSplitMode && !faceMergeVisible && relatedPhotos.length > 0 ?
                <div className="person-sheet-grid">
                      {relatedPhotos.map((item, idx) => {
                    const thumb = item.thumbUrl || item.url || '';
                    const titleText = item.title || `照片 ${idx + 1}`;
                    const albumLabel = item.projectName || (item.projectId ? `相册 #${item.projectId}` : '来源相册未记录');
                    const albumUrl = buildPhotoFocusUrl(item.projectId, item.photoId || item.id);
                    return (
                      <article className="person-sheet-card" key={`${item.id || 'face-photo'}-${idx}`}>
                            <button
                          type="button"
                          className="person-sheet-thumb-btn"
                          onClick={() => openRelatedFacePhoto(item)}
                          title="点击预览照片">
                          
                              {thumb ?
                          <img
                            src={thumb}
                            alt={titleText}
                            className="person-sheet-thumb"
                            loading="lazy"
                            decoding="async" /> :


                          <div className="person-sheet-thumb person-sheet-thumb-empty">无图</div>
                          }
                            </button>

                            <div className="person-sheet-card-body">
                              <div className="person-sheet-card-title" title={titleText}>{titleText}</div>
                              {albumUrl ? <a className="person-sheet-album-link" href={albumUrl}
                                target="_blank" rel="noopener noreferrer" title="跳转相册">{albumLabel}</a>
                                : <span className="person-sheet-card-title">{albumLabel}</span>}
                            </div>
                          </article>);

                  })}
                    </div> :
                !faceSplitMode && !faceMergeVisible ?
                !facePersonLoading && !facePersonData.readFailed && facePersonData.personId && <Empty description="暂无关联照片" /> :
                null}
                  {!faceSplitMode && !faceMergeVisible && facePersonData.photoHasMore ?
                <div className="person-sheet-more">
                      {facePersonPhotosError && <div role="alert">{facePersonPhotosError}</div>}
                      <Button loading={facePersonPhotosLoading} onClick={loadMoreFacePersonPhotos}>加载更多（已显示 {relatedPhotos.length}/{facePersonData.photoTotal}）</Button>
                    </div> :
                null}
                </div>);

          })() :
          null}
        </Modal>

        {/* Image viewer overlay (no container) */}
        {viewerVisible ? createPortal(
          <div ref={dialogRef} tabIndex={-1} className="viewer-overlay viewer-overlay--workspace is-open" {...viewerAppearance.surfaceProps} onClick={closeViewer} role="dialog" aria-modal="true" aria-label="媒体查看器">
            <div className="mamage-dynamic-backdrop viewer-backdrop" aria-hidden="true" />
            <div className={`viewer-wrap${viewerDetailsVisible || viewerToneVisible ? ' has-details' : ''}${viewerToneVisible ? ' has-tone-editor' : ''}`} style={{ '--viewer-direction': viewerDirection }}>
              {/* 顶部状态栏：关闭+计数+摄影师·环节 | AI 分+推荐+原图开关（只读状态集中于此） */}
              <div className="viewer-topbar" onClick={(e) => e.stopPropagation()}>
                <div className="viewer-topbar-left">
                  <button ref={closeButtonRef} type="button" className="viewer-topbar-close" aria-label="关闭" onClick={() => closeViewer()}>
                    <IconClose />
                  </button>
                  <span className="viewer-topbar-counter">
                    {activeViewerSeq && sequencePosition >= 0 ?
                    `${sequencePosition + 1} / ${sequenceLength} · ${viewerSeq ? '找我结果' : '我上传的'}` :
                    `${Math.min(viewerIndex + 1, images.length)} / ${images.length}`}
                  </span>
                  <strong className="viewer-topbar-title" title={photoMetas?.[viewerIndex]?.title || ''}>
                    {photoMetas?.[viewerIndex]?.title || (currentViewerIsVideo ? '视频预览' : '照片预览')}
                  </strong>
                  {(() => {
                    const meta = photoMetas && photoMetas[viewerIndex] || {};
                    const rawName = meta.photographerName || meta.photographer_name || meta.photographer || (meta.photographerId ? String(meta.photographerId) : null) || (meta.photographer_id ? String(meta.photographer_id) : null);
                    let label = rawName && String(rawName).trim() ? String(rawName) : null;
                    if (!label) {
                      try {
                        const list = project && (project.photos || project.images || project.gallery) || initialProject && (initialProject.photos || initialProject.images || initialProject.gallery) || [];
                        const found = Array.isArray(list) ? list.find((p) => p && (String(p.id) === String(meta.id) || String(p.photoId) === String(meta.id))) : null;
                        const fb = found ? found.photographerName || found.photographer || found.photographer_name || found.photographerId || found.photographer_id : null;
                        if (fb) label = String(fb);
                      } catch (e) {/* ignore */}
                      if (!label) label = meta.photographerId ? `摄影师#${meta.photographerId}` : meta.photographer_id ? `摄影师#${meta.photographer_id}` : null;
                    }
                    const section = meta.timelineSectionName || null;
                    const text = [label, section].filter(Boolean).join(' · ');
                    return text ? <span className="viewer-topbar-meta" title={text}>{text}</span> : null;
                  })()}
                </div>
                <div className="viewer-topbar-right">
                  {!currentViewerIsVideo && showAILabels && photoMetas?.[viewerIndex]?.id && photoAILabelMap[photoMetas[viewerIndex].id] ? (() => {
                    const label = photoAILabelMap[photoMetas[viewerIndex].id];
                    const meta = photoMetas[viewerIndex];
                    const score = getPhotoAiScore(meta);
                    const quality = getPhotoAiQuality(meta);
                    return (
                      <span
                        className={`viewer-chip viewer-topbar-chip ${getAISelectionChipClass(label)}`}
                        title={formatAiQualityTooltip(quality, score) || undefined}>
                        
                        {getAISelectionLabel(label)}{score !== null ? ` ${score}` : ''}
                      </span>);

                  })() : null}
                  {(() => {
                    const pid = photoMetas?.[viewerIndex]?.id;
                    if (currentViewerIsVideo || !pid) return null;
                    if (!(photoTagsMap[pid] || []).includes('推荐')) return null;
                    return <span className="viewer-chip viewer-topbar-chip viewer-chip--recommend">推荐</span>;
                  })()}
                  {!currentViewerIsVideo && photoMetas && photoMetas[viewerIndex] ?
                  <ViewerOriginalButton original={viewerShowOriginal} onClick={() => {
                    setViewerEnableOpenZoom(false); setViewerShowOriginal(value => !value);
                  }} /> :
                  null}
                  <ViewerDisplaySettings appearance={viewerAppearance.appearance} onChange={viewerAppearance.update} />
                </div>
              </div>
              <div
                className="viewer-img-wrap"
                onPointerDown={handleViewerPointerDown}
                onPointerUp={handleViewerPointerUp}
                onPointerCancel={handleViewerPointerCancel}>
                
                {currentViewerMeta || viewerMediaSrc ? (
                  <div className="viewer-img-stage" onClick={event => event.stopPropagation()}>
                    <div className="viewer-carousel">
                      <div className="viewer-slide is-active" key={currentViewerPhotoId || viewerIndex}>
                        <div className="viewer-face-image-surface">
                          {currentViewerIsVideo ? (
                            viewerMediaSrc ? <video ref={viewerVideoRef} src={viewerMediaSrc} className="viewer-carousel-img viewer-carousel-video"
                              controls playsInline preload="metadata" onLoadedMetadata={event => handleViewerImageLoad(currentViewerPhotoId, event, searchKeywordTrimmed && currentViewerMeta?.matchEvidence)} />
                              : <div className="viewer-carousel-img viewer-video-processing">
                                {getVideoUploadState(currentViewerMeta) === 'failed' ? '视频处理失败' : '视频转码中，稍后可播放'}
                              </div>
                          ) : <ViewerToneImage
                            src={viewerMediaSrc} photoId={currentViewerPhotoId} adjustments={viewerAdjustments}
                            exact={!isDefaultPhotoAdjustments(viewerAdjustments)} interactive={viewerToneVisible}
                            comparison={viewerToneHoldingOriginal ? 'original' : viewerToneComparison}
                            cropMode={viewerToneMode === 'crop'} cropAspect={viewerToneAspect} editingDisabled={viewerToneSaving}
                            onCropChange={crop => updateToneDraft('crop', crop)} onCropStart={beginToneGesture}
                            onCropEnd={() => { toneGestureRef.current = false; }} onSourceSize={setViewerToneSourceSize}
                            faces={viewerToneVisible ? currentViewerFaces : undefined} onAnalysis={receiveToneAnalysis} onToneError={receiveToneError}
                            maxSize={viewerShowOriginal ? 2600 : 1600} pixelVariant={viewerShowOriginal ? 'original' : 'thumb'}
                            alt={currentViewerMeta?.description || currentViewerMeta?.title || `相册照片 ${viewerIndex + 1}`}
                            className={`viewer-carousel-img${viewerEnableOpenZoom ? ' viewer-img--open-zoom' : ''}`}
                            style={getPhotoAdjustmentStyle(viewerAdjustments)} onLoad={event => handleViewerImageLoad(currentViewerPhotoId, event)} />}
                          {!currentViewerIsVideo && viewerFaceOverlayVisible && !viewerToneVisible && currentViewerFaces.length > 0 ? (
                            <div className="viewer-face-layer">
                              {currentViewerFaces.map((face, index) => {
                                const label = face.label || `人脸#${face.faceNo || index + 1}`;
                                return <button key={face.faceId || index} type="button" className="viewer-face-box"
                                  style={getViewerFaceBoxStyle(face, currentViewerPhotoId)} title={label}
                                  onClick={event => { event.stopPropagation(); openFacePersonModal(face); }}>
                                  <span className="viewer-face-box-label">{label}</span>
                                </button>;
                              })}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>

              {viewerToneVisible && !currentViewerIsVideo && photoMetas && photoMetas[viewerIndex] ?
              <GlassReveal open className="viewer-panel-slot">
                <PhotoToneControls
                  draft={viewerToneDraft} analysis={viewerToneAnalysis}
                  busy={viewerToneMode === 'crop' ? false : viewerToneAnalyzing} saving={viewerToneSaving}
                  error={viewerToneMode === 'crop' ? '' : viewerToneError}
                  facesLoading={viewerToneFacesLoading}
                  mode={viewerToneMode} onMode={(mode) => {setViewerToneMode(mode);
                    if (mode === 'crop') {setViewerToneComparison('adjusted');setViewerToneAnalyzing(false);setViewerToneError('');}}}
                  aspect={viewerToneAspect} onAspect={setToneAspect}
                  onRotate={(degrees) => updateToneDraft('rotation', degrees)}
                  onResetCrop={() => commitToneDraft({ ...viewerToneDraft, rotation: 0, crop: null })}
                  sourceSize={viewerToneSourceSize} outputSize={toneOutputSize}
                  dirty={toneDirty} comparison={viewerToneComparison} holdingOriginal={viewerToneHoldingOriginal}
                  onCompare={setViewerToneComparison} onHoldOriginal={setViewerToneHoldingOriginal} onChange={updateToneDraft}
                  onGestureStart={beginToneGesture} onGestureEnd={() => {toneGestureRef.current = false;}}
                  onAuto={autoTuneCurrentPhoto} onReset={resetViewerTone} onSave={saveViewerTone}
                  onClose={() => setViewerToneVisible(false)}
                  onUndo={undoViewerTone} onRedo={redoViewerTone}
                  canUndo={viewerToneHistory.past.length > 0} canRedo={viewerToneHistory.future.length > 0}
                  histogram={<HistogramView histogram={viewerToneAnalysis?.adjustedHistogram} />} />
                
                </GlassReveal> :
              null}

              {/* 底部信息+操作坞：语义信息卡 + 一条图标操作栏，全部集中在此 */}
              <div className="viewer-dock" onClick={(e) => e.stopPropagation()}>
                <GlassReveal open={viewerDetailsVisible && !viewerToneVisible} className="viewer-panel-slot">
                <aside className="viewer-details-panel glass-reveal-surface" id="viewer-details-panel" aria-label="媒体信息">
                  <div className="viewer-sidebar-head">
                    <div><span>{currentViewerIsVideo ? '视频信息' : '照片信息'}</span><strong>{photoMetas?.[viewerIndex]?.originalFilename || photoMetas?.[viewerIndex]?.title || '未命名'}</strong></div>
                    <button type="button" aria-label="关闭信息" title="关闭信息" onClick={() => setViewerDetailsVisible(false)}><IconClose /></button>
                  </div>
                {photoMetas && photoMetas[viewerIndex] ? (() => {
                      const meta = photoMetas[viewerIndex] || {};
                      const state = getPhotoSemanticState(meta);
                      const { description, tags, pending } = state;
                      const hasDesc = !!description;
                      const hasTags = tags.length > 0;
                      const videoAnalysis = currentViewerIsVideo ? currentViewerVideoAnalysis : null;
                      const videoGlobal = getVideoSemanticGlobal(videoAnalysis);
                      const videoTotalSemantic = String(videoGlobal.totalSemantic || videoAnalysis?.totalSemantic || videoAnalysis?.detailedSummary || '').trim();
                      const videoSummary = String(videoGlobal.description || videoGlobal.summary || videoAnalysis?.summary || description || '').trim();
                      const videoTags = toVideoSemanticList([...(Array.isArray(videoGlobal.tags) ? videoGlobal.tags : []), ...tags], 18);
                      const videoEntities = toVideoSemanticList(videoGlobal.keyEntities || videoGlobal.entities || videoGlobal.keyObjects, 12);
                      const videoVisibleText = toVideoSemanticList(videoGlobal.visibleText, 12);
                      const videoSearchTerms = toVideoSemanticList(videoGlobal.searchTerms, 16);
                      const videoNarrative = toVideoSemanticList(videoGlobal.narrative, 8);
                      const videoKeyMoments = (Array.isArray(videoGlobal.keyMoments) ? videoGlobal.keyMoments : []).
                      filter((item) => item && typeof item === 'object').
                      slice(0, 8);
                      const videoSegments = (Array.isArray(videoAnalysis?.segments) ? videoAnalysis.segments : []).
                      filter((item) => item && typeof item === 'object').
                      slice(0, 24);
                      const videoTranscript = getVideoTranscript(videoAnalysis);
                      const videoCoverage = videoAnalysis?.coverage || {};
                      const videoDuration = Number(videoCoverage.duration || videoCoverage.end || 0);
                      const videoPending = currentViewerIsVideo && !videoAnalysis && (pending || currentViewerVideoAnalysisLoading);
                      const editable = canEditItem(meta);
                      return (
                        <div
                          className={`viewer-info-card${editable ? ' is-editable' : ''}${currentViewerIsVideo ? ' has-video-semantic' : ''}${currentViewerIsVideo && viewerVideoAnalysisExpanded ? ' is-expanded' : ''}`}
                          onClick={(e) => e.stopPropagation()}>
                          
                          {editable ?
                          <fieldset className="viewer-edit-panel" disabled={viewerEditSaving}>
                              <label className="viewer-edit-label" htmlFor="viewer-description"><PhotoFieldLabel name="描述" source={meta.descriptionSource} /></label>
                              <textarea id="viewer-description" className="viewer-edit-textarea" value={viewerEditDescription} onChange={(e) => setDraftDescription(e.target.value)} rows={4} placeholder="添加描述" />
                              <label className="viewer-edit-label" htmlFor="viewer-tag-input"><PhotoFieldLabel name="标签" source={meta.tagsSource} /></label>
                              <TagEditor id="viewer-tag-input" tags={viewerEditTags} onChange={setDraftTags}
                                draft={viewerEditTagInput} onDraftChange={setViewerEditTagInput} disabled={viewerEditSaving} />
                              {viewerEditDirty || viewerEditSaving || viewerEditError ?
                            <div className="viewer-edit-actions">
                                  <span role="status">{viewerEditSaving ? '保存中' : '未保存'}</span>
                                  <Button size="small" onClick={resetViewerPhotoEdit} disabled={viewerEditSaving}>撤销</Button>
                                  <Button size="small" theme="solid" type="primary" onClick={saveViewerPhotoEdit} loading={viewerEditSaving}>保存</Button>
                                </div> :
                            null}
                              {viewerEditError ? <p className="viewer-edit-error" role="alert">{viewerEditError}</p> : null}
                            </fieldset> :
                          null}
                          {currentViewerIsVideo ?
                          <div className="viewer-video-semantic">
                               <div className="viewer-video-semantic-head">
                                 <div className="viewer-video-semantic-title">
                                   <IconSparkleAI />
                                   <div>
                                     <strong>全片理解</strong>
                                     <span>
                                       {videoAnalysis ?
                                    `已覆盖 ${videoDuration ? formatVideoSemanticTime(videoDuration) : '全片'}${videoCoverage.segmentCount ? ` · ${videoCoverage.segmentCount} 个时段` : ''}` :
                                    videoPending ? '正在抽样理解全片' : '尚未生成全片时间线'}
                                     </span>
                                   </div>
                                 </div>
                                 {videoAnalysis ?
                              <button
                                type="button"
                                className="viewer-video-semantic-toggle"
                                onClick={(e) => {e.stopPropagation();setViewerVideoAnalysisExpanded((value) => !value);}}>
                                
                                     {viewerVideoAnalysisExpanded ? '收起' : '展开'}
                                   </button> :
                              null}
                               </div>
                               {videoPending ?
                            <div className="viewer-video-semantic-pending">
                                   <span className="detail-analysis-dot" />
                                   正在理解全片，结果完成后会自动显示
                                 </div> :
                            null}
                               {videoAnalysis ?
                            <>
                                   {videoSummary ? <div className="viewer-video-semantic-summary">{videoSummary}</div> : null}
                                   {videoTags.length ?
                              <div className="viewer-semantic-tags viewer-video-semantic-tags">
                                       {videoTags.map((tag) => <span key={tag} className="viewer-semantic-tag">{tag}</span>)}
                                     </div> :
                              null}
                                   {viewerVideoAnalysisExpanded ?
                              <div className="viewer-video-semantic-details">
                                       {videoTotalSemantic ?
                                <section className="viewer-video-semantic-section">
                                           <h4>总语义</h4>
                                           <p>{videoTotalSemantic}</p>
                                         </section> :
                                null}
                                       {videoGlobal.event || videoGlobal.setting ?
                                <div className="viewer-video-semantic-facts">
                                           {videoGlobal.event ? <span><b>活动</b>{videoGlobal.event}</span> : null}
                                           {videoGlobal.setting ? <span><b>场景</b>{videoGlobal.setting}</span> : null}
                                         </div> :
                                null}
                                       {videoKeyMoments.length ?
                                <section className="viewer-video-semantic-section">
                                           <h4>重点片段</h4>
                                  <VideoTimeline items={videoKeyMoments} onSeek={seekViewerVideo}
                                    label={(moment, index) => moment.summary || moment.reason || moment.description || `第 ${index + 1} 个重点片段`} />
                                         </section> :
                                null}
                                       {videoSegments.length ?
                                <section className="viewer-video-semantic-section">
                                           <h4>全程时间线</h4>
                                  <VideoTimeline items={videoSegments} className="viewer-video-timeline--full" onSeek={seekViewerVideo}
                                    label={(segment, index) => segment.summary || segment.eventStage || segment.description || `第 ${index + 1} 段`} />
                                         </section> :
                                null}
                                       {videoTranscript && <VideoTranscript key={currentViewerPhotoId} transcript={videoTranscript} onSeek={seekViewerVideo} />}
                                       {videoNarrative.length ?
                                <section className="viewer-video-semantic-section">
                                           <h4>叙事索引</h4>
                                           <div className="viewer-video-semantic-lines">{videoNarrative.map((line, index) => <span key={`${line}-${index}`}>{line}</span>)}</div>
                                         </section> :
                                null}
                                       {videoEntities.length || videoVisibleText.length || videoSearchTerms.length ?
                                <div className="viewer-video-semantic-lists">
                                           {videoEntities.length ? <div><b>人物与物件</b><span>{videoEntities.join(' · ')}</span></div> : null}
                                           {videoVisibleText.length ? <div><b>画面文字</b><span>{videoVisibleText.join(' · ')}</span></div> : null}
                                           {videoSearchTerms.length ? <div><b>检索词</b><span>{videoSearchTerms.join(' · ')}</span></div> : null}
                                         </div> :
                                null}
                                     </div> :
                              null}
                                 </> :

                            <>
                                   {!editable && <PhotoDescription summary={description} tags={tags}
                                     descriptionSource={!readOnly && meta.descriptionSource} tagsSource={!readOnly && meta.tagsSource} />}
                                 </>
                            }
                             </div> :

                          <div className="viewer-semantic-panel">
                               {searchKeywordTrimmed && <SearchMatchEvidence evidence={meta.matchEvidence} />}
                               {pending && !hasDesc && !hasTags &&
                            <div className="viewer-analysis-pending">
                                   <span className="detail-analysis-dot" />
                                   语义分析中
                                 </div>
                            }
                               <PhotoDescription
                              key={state.photoId || viewerIndex}
                              photoId={state.photoId}
                              summary={editable ? '' : description}
                              descriptionSource={!readOnly && meta.descriptionSource} tags={editable ? null : tags} tagsSource={!readOnly && meta.tagsSource}
                              initialDetail={meta.detailedDescription}
                              initialOcr={readOnly ? null : meta.ocrText}
                              matchEvidence={!readOnly && searchKeywordTrimmed && meta.matchEvidence}
                              initialPeopleEnabled={meta.personObservationsEnabled}
                              analysisStatus={state.aiStatus}
                              loadPhoto={readOnly ? undefined : getPhotoById}
                              loadPeople={readOnly ? undefined : getPhotoPersonObservations} />
                            
                              {(() => {
                              const meta = photoMetas[viewerIndex] || {};
                              const quality = getPhotoAiQuality(meta);
                              const score = getPhotoAiScore(meta);
                              if (!quality || !quality.reason && score === null) return null;
                              return (
                                <div className="viewer-ai-verdict" title={formatAiQualityTooltip(quality, score) || undefined}>
                                    <span className="viewer-ai-verdict-score">AI 选片{score !== null ? ` ${score} 分` : ''}</span>
                                    {quality.reason ? <span className="viewer-ai-verdict-reason">{quality.reason}</span> : null}
                                    {Array.isArray(quality.flags) && quality.flags.length ?
                                  <span className="viewer-ai-verdict-flags">{quality.flags.join(' · ')}</span> :
                                  null}
                                  </div>);

                            })()}
                            </div>
                          }
                        </div>);

                    })() : null}
                </aside>
                </GlassReveal>
                <div className="viewer-dock-actions" role="toolbar" aria-label="媒体操作">
                  {images.length > 1 ? <>
                    <button type="button" className="viewer-dock-btn viewer-step-btn" onClick={() => navigateViewer(-1)} aria-label="上一张" title="上一张"><IconChevronLeft /></button>
                    <button type="button" className="viewer-dock-btn viewer-step-btn" onClick={() => navigateViewer(1)} aria-label="下一张" title="下一张"><IconChevronRight /></button>
                    <span className="viewer-dock-divider" aria-hidden="true" />
                  </> : null}
                  {!readOnly && !currentViewerIsVideo && photoMetas && photoMetas[viewerIndex] &&
                  <button
                    type="button"
                    className={`viewer-dock-btn${viewerFaceOverlayVisible ? ' is-active' : ''}`}
                    title={viewerFaceOverlayVisible ? '隐藏人脸框' : '显示人脸框'}
                    onClick={(e) => {e.stopPropagation();handleDetectViewerFaces();}}>
                    
                      <IconFaceScan />
                      <span>人脸框</span>
                    </button>
                  }
                  {!readOnly && !currentViewerIsVideo && canEditPhotos && canEditItem(photoMetas?.[viewerIndex]) &&
                  <button
                    type="button"
                    className={`viewer-dock-btn${viewerToneVisible ? ' is-active' : ''}`}
                    title={viewerToneVisible ? '关闭调色' : '调色'}
                    onClick={(e) => {e.stopPropagation();openToneEditor();}}>
                    
                      <IconSliders />
                      <span>调色</span>
                    </button>
                  }
                  <ViewerInfoButton open={viewerDetailsVisible && !viewerToneVisible} controls="viewer-details-panel"
                    onClick={() => { setViewerDetailsVisible(viewerToneVisible || !viewerDetailsVisible); setViewerToneVisible(false); }} />
                  {(() => {
                    const meta = photoMetas?.[viewerIndex];
                    if (!meta || !meta.id) return null;
                    const hasRecommendTag = (photoTagsMap[meta.id] || []).includes('推荐');
                    if (!canEditTags || !canEditItem(meta) || hasRecommendTag) return null;
                    return (
                      <button
                        type="button"
                        className="viewer-dock-btn"
                        title="添加推荐标记"
                        onClick={(e) => {e.stopPropagation();addRecommendationTag();}}>
                        
                        <IconStar />
                        <span>推荐</span>
                      </button>);

                  })()}
                  {GROUP_RESCUE_VISIBLE && !readOnly && !currentViewerIsVideo && canEditPhotos && isGroupPhotoMeta(photoMetas?.[viewerIndex]) ?
                  <button
                    type="button"
                    className="viewer-dock-btn"
                    title="AI 从连拍中为每个人挑最佳表情，合成一张新合影"
                    onClick={(e) => {e.stopPropagation();openViewerRescue(photoMetas?.[viewerIndex]);}}>
                    
                      <IconGroupRescue />
                      <span>合影救场</span>
                    </button> :
                  null}
                  <button
                    type="button"
                    className="viewer-dock-btn viewer-dock-btn--primary"
                    title={currentViewerIsVideo ? '下载该视频' : viewerToneVisible ? viewerToneComparing ? '下载原图' : '下载当前调色' : '下载该照片'}
                    disabled={viewerToneVisible && (viewerToneAnalyzing || Boolean(viewerToneError))}
                    onClick={(e) => {e.stopPropagation();downloadCurrentPhoto();}}>
                    
                    <IconDownload />
                    <span>下载</span>
                  </button>
                </div>
                {currentViewerFaceError ?
                <div className="viewer-dock-error" title={currentViewerFaceError}>{currentViewerFaceError}</div> :
                null}
              </div>

            </div>
          </div>,
          document.body) : null}

        {/* Inline viewer edit 鈥?replaced modal with inline editor under the photo */}

        {/* 合影救场确认层：查看器语义入口打开，自动圈出连拍组 */}
        {GROUP_RESCUE_VISIBLE && viewerRescue && !viewerRescue.hidden ?
        <Modal
          title="合影救场"
          className="viewer-rescue-modal"
          visible
          onCancel={closeViewerRescue}
          footer={null}
          width={isMobile ? 'calc(100vw - 16px)' : 560}>
          
            <div className="viewer-rescue-body">
              {viewerRescue.phase === 'loading' ?
            <div className="viewer-rescue-state"><Spin tip="正在寻找这张照片的连拍参考" /></div> :
            viewerRescue.phase === 'pick' ?
            <>
                  <div className="viewer-rescue-hint">
                    以<b>当前照片为基底</b>，AI 会为里面的每个人检查表情：闭眼或状态不佳的，从参考照片
                    {viewerRescue.refIds && viewerRescue.refIds.length ? '和人脸库' : '（这张没有连拍参考）或人脸库'}
                    里找同一人的最佳瞬间换上。原照片不受影响。
                  </div>
                  {viewerRescue.refIds && viewerRescue.refIds.length ?
              <>
                      <div className="viewer-rescue-subtitle">连拍参考（可取消勾选）</div>
                      <div className="viewer-rescue-grid">
                        {viewerRescue.refIds.map((id) => {
                    const p = simPhotos[id];
                    const thumb = p ? p.thumbUrl || p.url || p.thumbSrc : null;
                    const picked = !!(viewerRescue.pickedMap && viewerRescue.pickedMap[id]);
                    return (
                      <button
                        key={id}
                        type="button"
                        className={`viewer-rescue-thumb${picked ? ' is-picked' : ''}`}
                        aria-pressed={picked}
                        onClick={() => toggleViewerRescuePick(id)}
                        title={picked ? '点击取消选择' : '点击选择'}>
                        
                              {thumb ? <img src={thumb} alt={`#${id}`} loading="lazy" /> : <span className="viewer-rescue-thumb-fallback">#{id}</span>}
                              <span className={`mamage-photo-checkmark viewer-rescue-thumb-check${picked ? ' is-on' : ''}`} aria-hidden="true" />
                            </button>);

                  })}
                      </div>
                    </> :

              <div className="viewer-rescue-subtitle">没有找到连拍，将直接从人脸库为每个人寻找替补脸。</div>
              }
                  <div className="viewer-rescue-actions">
                    <Button onClick={closeViewerRescue} type="tertiary">取消</Button>
                    <Button type="primary" onClick={startViewerRescue}>
                      开始修复{Object.keys(viewerRescue.pickedMap || {}).length ? `（${Object.keys(viewerRescue.pickedMap || {}).length} 张参考）` : '（用人脸库）'}
                    </Button>
                  </div>
                </> :
            viewerRescue.phase === 'running' ?
            <div className="viewer-rescue-state">
                  <Spin tip={viewerRescue.step || '合成中'} />
                  <Text type="secondary">大约需要 1-2 分钟。可以关闭此窗口，完成后会提示。</Text>
                </div> :
            viewerRescue.phase === 'done' ?
            <div className="viewer-rescue-state">
                  <Text>合成完成：替换了 {viewerRescue.replacedCount} 张人脸，新照片已加入相册末尾。</Text>
                  <Button type="primary" onClick={() => setViewerRescue(null)}>好的</Button>
                </div> :
            viewerRescue.phase === 'noop' ?
            <div className="viewer-rescue-state">
                  <Text>{viewerRescue.step || '这张合影里每个人已是最佳状态，无需合成。'}</Text>
                  <Button onClick={() => setViewerRescue(null)} type="tertiary">知道了</Button>
                </div> :

            <div className="viewer-rescue-state">
                  <Text type="danger">合成失败：{viewerRescue.error || '未知错误'}</Text>
                  <Button onClick={() => setViewerRescue(null)} type="tertiary">关闭</Button>
                </div>
            }
            </div>
          </Modal> :
        null}

        <FindMeModal
          visible={findMeOpen}
          mode="album"
          projectId={projectId}
          onClose={() => setFindMeOpen(false)}
          onPickPhoto={handleFindMePick} />
        

      </div>
    </div>);

}

// 守卫必须在 hooks 之前：直接在主组件里提前 return 会让 hooks 变成条件调用。
function ProjectDetail(props) {
  if (!props.projectId) return null;
  return <ProjectDetailInner {...props} />;
}

export default ProjectDetail;
