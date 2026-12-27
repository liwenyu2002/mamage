import { readErrorBody, serverMessage } from './services/httpError.mjs';
import { getVideoTranscript } from '../../server/lib/editor_shared/videoEvidence.mjs';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { normalizeTimelineSections, getPhotoTimelineSectionId, getPhotoTimelineSectionLabel } from './utils/albumTimeline';
import VideoTranscript from './VideoTranscript';
import VideoTimeline from './VideoTimeline';
import { formatVideoSemanticTime, seekMediaTime, seekToTranscriptEvidence } from './utils/videoTime';
import { downloadBlob } from './utils/downloadBlob.js';
import AlbumTimelineEditor from './AlbumTimelineEditor';
import AlbumMasonry, { metadataAspectRatio } from './AlbumMasonry';
import AlbumPhotoWindow from './AlbumPhotoWindow';
import { prioritizeVisibleGalleryThumbnails, useGalleryImageRatios, useGalleryPreviewWarmup } from './useGalleryImages';
import SimilarPhotoCard from './SimilarPhotoCard';
import PhotoStationButton, { usePhotoStationTap } from './PhotoStationButton';
import PhotoSelectionBadges from './PhotoSelectionBadges';
import PhotoTagPreview from './PhotoTagPreview';
import DetailUploadBody from './DetailUploadBody';
import useUploadStaging, { acceptedUploadFiles, stagedFilesBySection, uploadFileGroups, isCurrentUploadScope, MOBILE_MEDIA_ACCEPT, DESKTOP_MEDIA_ACCEPT } from './useUploadStaging';
import { mergeAlbumPhotoMetadata } from './utils/albumPhotoMetadata';
import { getPhotoRecordId, getOriginalFilename, getMediaKind as getMediaTypeFromItem, isImageUrl, albumDownloadBase, mediaDownloadName, videoFileSource } from './utils/photoMedia';
import { ViewerInfoButton, ViewerInfoPanel, ViewerOriginalButton } from './ui/ViewerControls';
import { createPhotoFaceRead } from './services/photoFaceRead';
import useAlbumSelection from './useAlbumSelection';
import PhotoMetadataEditor, { usePhotoMetadataEditor } from './PhotoMetadataEditor';
import { AI_QUALITY_TAGS, formatAiQualityTooltip, getPhotoAiQuality, getPhotoAiScore, rankSimilarPhotos } from './utils/photoQuality';
import { readAlbumTags, readPhotoTags } from './utils/photoTags';
import { albumEditPayload } from './utils/albumMetadata';
import { eventDateKey, localMinute } from './utils/projectCalendar';
import { extractFaceNames } from './utils/photoPeople';
// src/ProjectDetail.jsx
import React from 'react';
import { Newspaper } from 'lucide-react';
import { parseRecordId } from './utils/recordId';
import useMaxWidth from './useMaxWidth';
import { createPortal } from 'react-dom';
import { Button, Tag, Spin, Empty, Modal, Input, Toast, HexLoader, Typography } from './ui';
import AlbumDetailsFields from './AlbumDetailsFields';
import AlbumFormModal from './AlbumFormModal';
import AlbumActionBar from './AlbumActionBar';
import AlbumFunctionsPopover from './AlbumFunctionsPopover';
import AlbumArticles from './AlbumArticles';
import AlbumSearchInput from './AlbumSearchInput';
import AlbumTimelineRail from './AlbumTimelineRail';
import AlbumSelectionBar from './AlbumSelectionBar';
import AlbumRecommendationReview from './AlbumRecommendationReview';
import { albumRecommendationScope } from './utils/albumRecommendationReview';
import storeTransferItems from './storeTransferItems';
import AlbumPhotoTransferDialog from './AlbumPhotoTransferDialog';
import AlbumPhotoTransferReceipt from './AlbumPhotoTransferReceipt';
import { prepareAlbumPhotoSelection } from './services/photoAlbumTransferService';
import PhotoDescription from './PhotoDescription';
import { FindMePhotoPreview, findMePreviewTarget } from './PhotoPreviewOverlay';
import SearchFeedback, { SearchScopeHeading, SearchCriteria, SearchEmpty, SearchFailure, SearchMatchEvidence, SearchSkeleton } from './SearchFeedback';
import {

  IconClose,

  IconInfoEdit,
  IconMasonryView,
  IconSimilarStack,
  IconSparkleAI,
  IconTimelineFlow,
  IconGridView,

  IconSearch,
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
import useDeferredComponent from './ui/useDeferredComponent';
import { cycleDialogTab } from './ui/dialogFocus';
import { isComposingKey } from './utils/keyboard';
import useNavigation, { useNavigationState } from './useNavigation';
import { navigate, getNavigation, navigatePhotoSearch, openMediaRoute, closeMediaRoute } from './utils/navigation';
import { updateProject, deleteProject } from './services/projectService';
import { canEditMetadata } from './utils/metadataEditPermissions';
import { getToken } from './services/authService';
import { assertCurrentSession, subscribeSessionChange, tabWorkspaceHeaders } from './services/sessionToken';
import { canReplayPhotoUpload, matchPhotoUploadFiles, photoUploadRecoveryScope } from './services/photoUploadRecovery';
import { createPhotoStatusPolling } from './services/photoStatusPolling';
import useProjectDetailGallery, {
  albumPhotographerName, getPhotoOriginalCandidate, getPhotoThumbCandidate, getVideoPlaybackCandidate,
  getVideoUploadState, isVideoMeta, normalizeProjectImageMeta,
} from './useProjectDetailGallery';
import { isVideoFile, photoUploadScope, getPhotoById, getPhotoPersonObservations, updatePhoto, assignPhotosTimelineSection, getFacePersonInfo, getFaceAvatar, getFacePersonPhotos, labelFacePerson, renameFacePerson, warmUploadApiProbe, deletePhotos, getPhotoFaces, runGroupRescueJob, getPersonFaces, previewPersonSplit, splitPerson } from './services/photoService';
import { resolveAssetUrl, BASE_URL, request } from './services/request';
import { readSimilarityPhotos } from './services/similarityPhotos';
import { findProjectPreviewIndex } from './utils/projectPreviewPhotos';
import PhotoAlbumLink from './PhotoAlbumLink';
import { readPhotoFocusIntent, consumePhotoFocusIntent, focusPhotoCard } from './utils/photoFocus';
import { downloadOriginalMedia, clearDirectMediaUrlCache, peekViewerDirectMediaLease } from './services/directStorage';
import useViewerDirectMedia from './useViewerDirectMedia';
import useViewerPhotoDetails from './useViewerPhotoDetails';
import { getBatchVideoDownload } from './services/batchVideoDownload';
import { PHOTO_DRAG_TYPE, hasDragType, hasTransferableThumbnail, isExternalFileDrag, readDraggedPhotos, writeDraggedPhotos } from './utils/photoDrag';
import FindMeModal from './FindMeModal';
import { faceSplitSelection } from './utils/faceSplitSelection';
import FaceThumbnail, { FaceSplitGroups, SplitFaceButton } from './FaceThumbnail';
import PersonFaceReview from './PersonFaceReview';
import PersonActivities from './PersonActivities';
import useFocusAfterRender from './ui/useFocusAfterRender';
import { thumbnailRegion } from '../../server/lib/editor_shared/faceAvatarRegion.mjs';
import FacePersonMerge, { FaceLabelChoice } from './FacePersonMerge';
import ExternalImportModal from './ExternalImportModal';
import ExternalImportStatus from './ExternalImportStatus';
import PermButton from './permissions/PermButton';
import { canAll, canAny, getPermissions } from './permissions/permissionStore';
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
import ViewerToneImage, { clearRenderedTonePhoto, requestRenderedToneBlob, requestWorkingToneSource } from './ProjectTonePreview';
import { rotatedSize, cropPixels, straightenedCrop, fitCropAspect } from '../../server/lib/photo_tone/geometry.mjs';
import {
  createInitialUploadProgress,
  getUploadFileKey,
  reduceUploadProgress } from
'./utils/uploadProgress';


const { Text } = Typography;
const ACTIVE_ANALYSIS_STATUSES = new Set(['pending', 'queued', 'running', 'processing']);
const GALLERY_INITIAL_RENDER_LIMIT = 96;
const NATIVE_GALLERY_LIMIT = GALLERY_INITIAL_RENDER_LIMIT * 3;
const SEARCH_STATION_FOOTER_HEIGHT = 44;
const NATIVE_TIMELINE_SECTION_LIMIT = 8;
const GALLERY_RENDER_BATCH_SIZE = 96;
const GROUP_RESCUE_VISIBLE = false;
const EMPTY_REVIEW_PHOTOS = [];
const TONE_SOURCE_CACHE_BYTES = 8 * 1024 * 1024;
const loadActivityAssets = () => import(/* webpackChunkName: "viewer-activity-assets" */ './ActivityAssetsPanel');
const loadToneControls = () => import(/* webpackChunkName: "viewer-tone-controls" */ './PhotoToneControls');



function isVideoUploadPlaceholder(meta) {
  return Boolean(meta && meta.uploadPlaceholder && getMediaTypeFromItem(meta) === 'video');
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

const requestFacePreview = process.env.NODE_ENV === 'development';

function faceReadMessage(error) {
  if (error?.code === 'PREVIEW_UNAVAILABLE') return '本地副本未同步人脸库，本机检测暂不可用';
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
    const declaredUnit = face.unit ?? rect.unit;
    const unit = ['px', 'pixel'].includes(declaredUnit) ? 'pixel'
      : declaredUnit === 'ratio' || normalizedHint || looksNormalized ? 'ratio' : 'pixel';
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

function viewerFaceDetections(payload) {
  const stored = normalizeFaceDetections(payload);
  if (stored.length || payload?.previewBoxes === undefined) return stored;
  if (!Array.isArray(payload.previewBoxes)) {
    throw Object.assign(new Error('Face preview unavailable'), { code: 'PREVIEW_UNAVAILABLE' });
  }
  return normalizeFaceDetections({ boxes: payload.previewBoxes, normalized: true })
    .map(face => ({ ...face, previewOnly: true }));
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
    // The viewer may seed personId from a cached face or cluster before the profile arrives.
    profilePersonId: profile && hasIdentity && !data.profilePending ? parseRecordId(identity) : null,
    faceId,
    personName,
    employeeNo: person.employeeNo || '', department: person.department || '', title: person.title || '',
    alias: person.alias || '', importance: Number(person.importance) || 0, note: person.note || '',
    displayName: personName || (personId ? `人物#${personId}` : sourceFace?.faceNo ? `人脸#${sourceFace.faceNo}` : '未标注人物'),
    reviewCandidates: !personId && Array.isArray(data.reviewCandidates) ? data.reviewCandidates : [],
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
  onBack,
  initialOpenPhotoId,
  initialOpenPhotoSrc,
  onInitialOpenPhotoHandled,
  initialOpenUpload = false,
  onInitialUploadHandled,
  compactHeader = false,
  readOnly = false,
  currentUser = null,
  galleryMode: controlledGalleryMode,
  onGalleryModeChange,
  onProjectHeaderChange,
  onFocusHeaderSearch,
  onShareAlbum,
  reportScope, onWriteReport,
  shareUnitId,
  albumCopyReceipt,
  stationSelectionRef,
  galleryOpening
}) {
  const route = useNavigation();
  const routeParams = new URL(route.url, window.location.origin).searchParams;
  const routePhotoId = routeParams.get('photoId');
  const routeProjectId = routeParams.get('projectId');
  const reviewingTransfer = Boolean(route.entry.views?.albumTransferReview);
  const galleryUnitId = shareUnitId === undefined ? currentUser?.activeUnitId : shareUnitId;
  const searchKeyword = routeParams.get('q') || '';
  const searchKeywordTrimmed = searchKeyword.trim();
  const galleryRetryRef = React.useRef(null);
  const galleryFocus = React.useRef(null);
  const scrollAnchor = React.useRef(null);
  const initialScroll = React.useRef(route.entry.scroll?.y > 0 && !searchKeywordTrimmed ? route.entry.scroll : null);
  const galleryRef = React.useRef(null);
  const prioritizeFirstThumbnails = React.useCallback(signal => {
    const params = new URLSearchParams(window.location.search);
    if (initialScroll.current || ['photoId', 'focusPhotoId', 'q'].some(key => params.has(key))) return;
    return prioritizeVisibleGalleryThumbnails(galleryRef.current, signal);
  }, []);
  const [viewerOpenerId, setViewerOpenerId] = React.useState(null);
  const [galleryRenderLimit, setGalleryRenderLimit] = useNavigationState('galleryLimit', GALLERY_INITIAL_RENDER_LIMIT);
  const [viewerVisible, setViewerVisible] = React.useState(false);
  const [viewerIndex, setViewerIndex] = React.useState(0);
  const [viewerToneVisible, setViewerToneVisible] = React.useState(false);
  const [timelineEditVisible, setTimelineEditVisible] = React.useState(false);
  const [photoAdjustmentsMap, setPhotoAdjustmentsMap] = React.useState({});
  // 限定翻页序列（photoMetas 索引数组）：拍照找我等场景只在命中集合内切换；null=整册顺序
  const [viewerSeq, setViewerSeq] = React.useState(null);
  const viewerState = React.useRef(null);
  React.useLayoutEffect(() => {
    viewerState.current = { visible: viewerVisible, index: viewerIndex, sequence: viewerSeq };
  }, [viewerVisible, viewerIndex, viewerSeq]);
  // parsed photo tags and descriptions indexed by photo ID
  const [photoInfo, setPhotoInfo] = React.useState(() => new Map());
  const rememberPhotoMetadata = React.useCallback(photos => {
    setPhotoInfo(previous => mergeAlbumPhotoMetadata(previous, photos));
  }, []);
  const rememberAlbumPhotos = React.useCallback(metas => {
    rememberPhotoMetadata(metas);
    const adjustments = {};
    for (const meta of metas) {
      const id = getPhotoRecordId(meta);
      if (id && Object.hasOwn(meta, 'adjustments')) adjustments[id] = normalizePhotoAdjustments(meta.adjustments);
    }
    if (Object.keys(adjustments).length) setPhotoAdjustmentsMap(previous => ({ ...previous, ...adjustments }));
  }, [rememberPhotoMetadata]);

  const beforeGalleryPublish = React.useCallback((metas, previous, preserveScroll) => {
    const viewer = viewerState.current;
    if ((viewer?.visible || preserveScroll) && previous.length) {
      const indexes = new Map();
      for (const [index, meta] of metas.entries()) {
        const id = getPhotoRecordId(meta);
        if (id && !indexes.has(id)) indexes.set(id, index);
      }
      const nextIndex = oldIndex => indexes.get(getPhotoRecordId(previous[oldIndex]));
      if (viewer?.visible) {
        const index = nextIndex(viewer.index);
        if (index === undefined) {
          setViewerVisible(false);
          setViewerToneVisible(false);
          setViewerSeq(null);
        } else {
          setViewerIndex(index);
          if (viewer.sequence) {
            const sequence = viewer.sequence.indexes.map(nextIndex).filter(value => value !== undefined);
            setViewerSeq({ ...viewer.sequence, indexes: sequence });
          }
        }
      }
      if (preserveScroll && !viewer?.visible && !new URLSearchParams(window.location.search).has('focusPhotoId')) {
        for (const card of galleryRef.current?.querySelectorAll('.detail-photo-item[data-photo-id]') ?? []) {
          const rect = card.getBoundingClientRect();
          const index = indexes.get(card.dataset.photoId);
          if (index === undefined || rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
          scrollAnchor.current = { id: card.dataset.photoId, top: rect.top };
          setGalleryRenderLimit(limit => Math.max(limit, index + 1));
          break;
        }
      }
    }
  }, [setGalleryRenderLimit]);

  const beforeGalleryReadSettles = React.useCallback(outcome => {
    const active = document.activeElement;
    if (outcome === 'retried') {
      if (active === galleryRetryRef.current) galleryFocus.current = 'functions';
      return;
    }
    if (active === document.body || active?.closest('.timeline-editor, .album-action-bar, .album-batch-bar')) {
      galleryFocus.current = 'retry';
    }
    setTimelineEditVisible(false);
  }, []);

  const {
    project, setProject, images, photoMetas,
    galleryPhase, gallerySettled, albumReady, accessLost, canBrowse, loading, error,
    galleryError, galleryChangesSaved, isAlbumReady, isGalleryDenied, retryGallery,
    reloadGalleryFromServer, refreshAfterAlbumEdit, editGalleryRows, reconcileGalleryRows, appendImportedPhotos, mergeUploadReceipts,
    albumSearchOptions, albumSearch, hasAlbumSearch, refreshAlbumSearch, importCursorRows,
  } = useProjectDetailGallery({
    projectId, galleryUnitId, readOnly, reviewingTransfer, searchKeywordTrimmed, galleryOpening,
    rememberAlbumPhotos, beforePublish: beforeGalleryPublish, beforeReadSettles: beforeGalleryReadSettles, prioritizeFirstThumbnails,
  });
  const DISABLE_UPLOAD_FEATURE = readOnly || !albumReady;
  const DISABLE_DELETE_FEATURE = readOnly || !albumReady;
  React.useEffect(() => {
    if (albumReady || !initialScroll.current) return undefined;
    const stop = () => { initialScroll.current = null; };
    const events = ['pointerdown', 'wheel', 'touchstart', 'keydown'];
    for (const event of events) window.addEventListener(event, stop, { passive: true });
    return () => { for (const event of events) window.removeEventListener(event, stop); };
  }, [albumReady]);
  React.useLayoutEffect(() => {
    const saved = albumReady && initialScroll.current;
    if (saved) {
      const params = new URLSearchParams(window.location.search);
      if (!params.has('focusPhotoId') && !params.has('photoId') && !params.has('q')) {
        scrollAnchor.current = null;
        // The window can still be measuring its tracks on a restored route.
        const frame = requestAnimationFrame(() => {
          if (initialScroll.current !== saved) return;
          initialScroll.current = null;
          window.scrollTo({ left: saved.x, top: saved.y, behavior: 'instant' });
        });
        return () => cancelAnimationFrame(frame);
      }
      initialScroll.current = null;
    }
    const anchor = scrollAnchor.current;
    if (!anchor) return undefined;
    const restoreAnchor = () => {
      if (scrollAnchor.current !== anchor) return true;
      const card = galleryRef.current?.querySelector(`[data-photo-id="${CSS.escape(anchor.id)}"]`);
      if (!card) return false;
      scrollAnchor.current = null;
      window.scrollBy({ top: card.getBoundingClientRect().top - anchor.top, behavior: 'instant' });
      return true;
    };
    if (restoreAnchor()) return undefined;
    const frame = requestAnimationFrame(() => {
      if (!restoreAnchor() && scrollAnchor.current === anchor) scrollAnchor.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [images, albumReady]);

  const closeFacePersonModalRef = React.useRef(null);
  const [focusPhotoId, setFocusPhotoId] = React.useState(null);
  const [highlightedPhotoId, setHighlightedPhotoId] = React.useState(null);
  const photoFocusControllerRef = React.useRef(null);
  React.useEffect(() => () => {
    photoFocusControllerRef.current?.cleanup();
    photoFocusControllerRef.current = null;
  }, [projectId, focusPhotoId]);
  React.useEffect(() => {
    const intent = readPhotoFocusIntent(route.url);
    setFocusPhotoId(intent?.projectId === String(projectId) ? intent.photoId : null);
  }, [projectId, route.url]);

  // upload / staging
  const [uploadMode, setUploadMode] = React.useState(false);
  const [recoveryRecords, setRecoveryRecords] = React.useState([]);
  const [selectingRecovery, setSelectingRecovery] = React.useState(false);
  const [recoveryHint, setRecoveryHint] = React.useState('');
  const recoverySelection = React.useRef(null);
  const albumSessionToken = getToken();
  const uploadUserId = currentUser?.id;
  const uploadOrgId = currentUser?.organization_id ?? currentUser?.organizationId;
  const recoveryScope = React.useMemo(() => readOnly ? null
    : photoUploadRecoveryScope(uploadUserId, uploadOrgId, galleryUnitId, projectId, albumSessionToken),
  [readOnly, uploadUserId, uploadOrgId, galleryUnitId, projectId, albumSessionToken]);
  React.useEffect(() => () => { recoverySelection.current = null; }, [recoveryScope]);
  const uploadLinkHandled = React.useRef(false);
  const staging = useUploadStaging();
  const { rows: staged, files: stagingFiles, review, add, remove, clear, applyResults,
    checkingFiles, isCheckingFiles, cancelPendingSelections } = staging;
  const [autoUploadFromCount, setAutoUploadFromCount] = React.useState(null);
  const [selectedUploadSectionId, setSelectedUploadSectionId] = React.useState('');
  const [uploading, setUploading] = React.useState(false);
  const uploadInFlight = React.useRef(false);
  const uploadScopeGuard = React.useRef(null);
  React.useLayoutEffect(() => {
    cancelPendingSelections();
    setAutoUploadFromCount(null);
    const controller = new AbortController();
    uploadScopeGuard.current = controller;
    const unsubscribe = subscribeSessionChange(() => {
      if (getToken() === albumSessionToken) return;
      controller.abort();
      cancelPendingSelections();
      setAutoUploadFromCount(null);
    });
    return () => { unsubscribe(); controller.abort(); };
  }, [albumSessionToken, uploadUserId, uploadOrgId, galleryUnitId, projectId, readOnly, cancelPendingSelections]);
  const [uploadProgress, setUploadProgress] = React.useState(null);
  const [externalImportVisible, setExternalImportVisible] = React.useState(false);
  const [externalImportRefreshKey, setExternalImportRefreshKey] = React.useState(0);
  const [activityAssetsFrom, setActivityAssetsFrom] = React.useState(null);
  const { Component: ActivityAssetsPanel, failed: activityLoadFailed, retry: retryActivity } =
    useDeferredComponent(loadActivityAssets, Boolean(activityAssetsFrom));
  const closeActivityAssets = () => {
    setActivityAssetsFrom(null);
    focusAlbumControlAfterRender(() => activityAssetsFrom === 'articles' ? articlesToggleRef.current : albumFunctionsRef.current,
      { preventScroll: true });
  };
  const articlesToggleRef = React.useRef(null);
  const [reportHits, setReportHits] = React.useState(null);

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
  // selection / delete
  const [deleteMode, setDeleteMode] = React.useState(false);
  const [recommendationReview, setRecommendationReview] = React.useState(false);
  const selectingGallery = albumReady && deleteMode && !recommendationReview;
  const [reviewRenderLimit, setReviewRenderLimit] = React.useState(GALLERY_INITIAL_RENDER_LIMIT);
  const [mediaFilter, setMediaFilter] = useNavigationState('albumMediaFilter', 'all');
  const [onlyOwnUploads, setOnlyOwnUploads] = useNavigationState('albumOwnUploads', false);
  const filterUserRef = React.useRef(currentUser?.id);
  React.useEffect(() => {
    if (filterUserRef.current !== currentUser?.id) setOnlyOwnUploads(false);
    filterUserRef.current = currentUser?.id;
  }, [currentUser?.id, setOnlyOwnUploads]);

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

  const selectionScope = onlyOwnUploads || mediaFilter !== 'all' ? mediaFilteredIndexes : undefined;
  const { selectedMap, selectedIndexes, clearSelection, replaceSelection, toggleSelection } =
    useAlbumSelection(photoMetas, getPhotoRecordId, selectionScope);
  const selectedCount = selectedIndexes.length;
  React.useEffect(() => {
    clearSelection();
    setDeleteMode(false);
    setRecommendationReview(false);
  }, [projectId, currentUser?.id, shareUnitId, readOnly, albumSearchOptions, albumSearch.mode, clearSelection]);
  const [deletingPhotos, setDeletingPhotos] = React.useState(false);
  const [albumTransfer, setAlbumTransfer] = React.useState(null);
  const [albumTransferReceipt, setAlbumTransferReceipt] = React.useState(null);
  const ownPhotosOnly = currentUser?.photoDeleteScope === 'own';
  const canDeleteItem = React.useCallback((meta) => canDeletePhoto(meta, currentUser, {
    readOnly, projectUnitId: project?.unitId
  }), [currentUser, readOnly, project?.unitId]);
  const canEditItem = React.useCallback((meta) => isAlbumReady() && canEditMetadata(meta, currentUser, {
    readOnly, unitId: project?.unitId
  }), [isAlbumReady, currentUser, readOnly, project?.unitId]);
  const canEditAlbumInfo = albumReady && canEditMetadata(project, currentUser, { kind: 'album', readOnly });
  const hasPerm = React.useCallback((key) => userPermissions.includes(key) || canAny(key), [userPermissions]);
  const canUpdateProject = hasPerm('projects.update') && canEditAlbumInfo;
  const canUploadPhotos = !DISABLE_UPLOAD_FEATURE && (hasPerm('photos.upload') || hasPerm('upload.photo'));
  const canDeletePhotos = !DISABLE_DELETE_FEATURE && hasPerm('photos.delete') &&
  ['own', 'unit', 'organization'].includes(currentUser?.photoDeleteScope);
  const canDeleteProject = !DISABLE_DELETE_FEATURE && hasPerm('projects.delete');
  const canEditTags = albumReady && hasPerm('tags.edit');
  const canEditPhotos = albumReady && hasPerm('photos.edit');
  const canPackDownload = albumReady && (readOnly || hasPerm('photos.zip'));
  const canEditFacePersonName = albumReady && hasPerm('faces.label');
  const canSplitFacePerson = albumReady && hasPerm('faces.merge');
  const canDeleteSelection = React.useMemo(() => {
    const selected = Object.keys(selectedMap || {});
    return selected.length > 0 && selected.every((index) => canDeleteItem(photoMetas?.[Number(index)]));
  }, [selectedMap, photoMetas, canDeleteItem]);

  const fileInputRef = React.useRef(null);
  const uploadDockRef = React.useRef(null);
  const dragPreviewRef = React.useRef(null);
  const [dragActive, setDragActive] = React.useState(false);
  const [uploadHover, setUploadHover] = React.useState(false);

  const [galleryWidth, setGalleryWidth] = React.useState(0);
  const galleryMoreRef = React.useRef(null);
  const [loadedRatios, handleGalleryImageLoad] = useGalleryImageRatios(images);
  const timelineDefaultModeProjectRef = React.useRef(null);
  // image viewer
  const editedSearch = React.useRef(null);
  const searchRegion = React.useRef(null);
  React.useEffect(() => {
    if (viewerVisible || !editedSearch.current) return;
    const needsRefresh = editedSearch.current === albumSearchOptions;
    editedSearch.current = null;
    if (needsRefresh) {
      // Refreshing unmounts the result tile that the viewer returned focus to.
      if (document.activeElement?.closest('.detail-photo-item')) searchRegion.current?.focus({ preventScroll: true });
      refreshAlbumSearch();
    }
  }, [viewerVisible, albumSearchOptions, refreshAlbumSearch]);
  const [viewerDetailsVisible, setViewerDetailsVisible] = React.useState(() => typeof window !== 'undefined' && window.innerWidth > 900);
  const viewerInfoButtonRef = React.useRef(null);
  const [publicationOutlet, setPublicationOutlet] = React.useState(null);
  const publicationOrigin = React.useRef(null);
  const viewerAppearance = useViewerAppearance();
  const [viewerDirection, setViewerDirection] = React.useState(1);
  const currentViewerIsVideo = React.useMemo(() => isVideoMeta(photoMetas?.[viewerIndex]), [photoMetas, viewerIndex]);
  const [viewerEnableOpenZoom, setViewerEnableOpenZoom] = React.useState(false);
  // whether viewer currently shows the original image (toggle per viewer open/index)
  const [viewerShowOriginal, setViewerShowOriginal] = React.useState(false);
  const [viewerFaceOverlayVisible, setViewerFaceOverlayVisible] = React.useState(false);
  const [viewerFaceMap, setViewerFaceMap] = React.useState({});
  const [viewerFaceErrorMap, setViewerFaceErrorMap] = React.useState({});
  const faceRead = React.useMemo(() => createPhotoFaceRead((id, signal) =>
    getPhotoFaces(id, {projectId, signal, previewBoxes: requestFacePreview}).then(viewerFaceDetections)), [projectId]);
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
  const splitSelection = React.useMemo(() => faceSplitSelection(faceSplitPreview, faceSplitMoveIds, faceSplitSeedIds),
    [faceSplitPreview, faceSplitMoveIds, faceSplitSeedIds]);
  const [faceSplitNewName, setFaceSplitNewName] = React.useState('');
  const [faceSplitSubmitting, setFaceSplitSubmitting] = React.useState(null);
  const [faceSplitConfirming, setFaceSplitConfirming] = React.useState(false);
  const faceSplitSubmittingRef = React.useRef(false);
  const faceSplitConfirmRef = React.useRef(null);
  const faceSplitPreviewActionsRef = React.useRef(null);
  const faceSplitResumeRef = React.useRef(null);
  const faceSplitGridRef = React.useRef(null);
  const focusAfterSplitRead = useFocusAfterRender();
  const [faceSplitError, setFaceSplitError] = React.useState('');
  React.useEffect(() => {
    if (faceSplitConfirming) {
      faceSplitConfirmRef.current?.focus({ preventScroll: true });
      faceSplitConfirmRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [faceSplitConfirming]);
  const [photoAnalysisPendingMap, setPhotoAnalysisPendingMap] = React.useState({});
  // Keep foreground and background metadata requests on the original tab's
  // workspace. Never let an old viewer silently adopt another identity.
  const albumReads = React.useMemo(() => {
    const headers = workspaceHeaders(galleryUnitId);
    const check = () => {
      assertCurrentSession(albumSessionToken);
      const workspace = tabWorkspaceHeaders(albumSessionToken);
      if (workspace && workspace['x-mamage-unit-id'] !== headers['x-mamage-unit-id']) {
        throw Object.assign(Error('相册所属工作空间已切换'), { code: 'AUTH_SESSION_CHANGED' });
      }
    };
    const scoped = load => async (id, options) => {
      check();
      const result = await load(id, { ...options, headers });
      check();
      return result;
    };
    return { photo: scoped(getPhotoById), people: scoped(getPhotoPersonObservations) };
  }, [albumSessionToken, galleryUnitId]);
  const photoPolling = React.useMemo(() => createPhotoStatusPolling(albumReads.photo), [albumReads]);
  const viewerVideoRef = React.useRef(null);
  const pendingVideoSeek = React.useRef(null);
  const [viewerVideoAnalysisMap, setViewerVideoAnalysisMap] = React.useState({});
  const [viewerVideoAnalysisLoadingMap, setViewerVideoAnalysisLoadingMap] = React.useState({});
  const [viewerVideoAnalysisExpanded, setViewerVideoAnalysisExpanded] = React.useState(false);
  // AI selection mode toggle
  const [showAILabels, setShowAILabels] = React.useState(false);
  const [viewerToneLoading, setViewerToneLoading] = React.useState(false);
  const toneMetadataRequest = React.useRef(null);
  const toneSourceCache = React.useRef(null);
  const [toneSource, setToneSource] = React.useState(null);
  const { Component: PhotoToneControls, failed: toneControlsFailed, retry: retryToneControls } =
    useDeferredComponent(loadToneControls, viewerToneVisible || viewerToneLoading);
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
  React.useLayoutEffect(() => {
    setSimGroups(null);setSimPhotos({});setSimError(null);setSimLoading(false);
    setSimSelectedMap({});setSimModalVisible(false);setSimDeleteMode(false);
    return () => {simRequestRef.current?.controller.abort();simRequestRef.current = null;};
  }, [projectId, readOnly, currentUser?.id, currentUser?.organization_id, galleryUnitId, accessLost]);
  // 合影救场（查看器入口）状态机：null | { phase: 'loading'|'pick'|'running'|'done'|'noop'|'failed'|'nogroup', ... }
  const [viewerRescue, setViewerRescue] = React.useState(null);
  const isMobile = useMaxWidth(768);
  const showPhotoStationAction = usePhotoStationTap();
  const compactArticles = compactHeader || isMobile;
  const viewerPointerRef = React.useRef({ active: false, pointerId: null, startX: 0, startY: 0 });
  const hasSearch = routeParams.has('q');
  const setSearchKeyword = React.useCallback(value => navigatePhotoSearch(value, { replace: hasSearch }), [hasSearch]);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const searching = Boolean(albumSearchOptions && albumSearch.loading);
  const searchError = albumSearchOptions ? albumSearch.error : null;
  const searchMeta = albumSearch.search;
  const [actionSheetOpen, setActionSheetOpen] = React.useState(false);
  const albumFunctionsRef = React.useRef(null);
  React.useLayoutEffect(() => {
    const target = galleryFocus.current;
    const retryReady = target === 'retry' && galleryPhase === 'failed';
    const functionsReady = target === 'functions' && gallerySettled;
    if (!retryReady && !functionsReady) return;
    galleryFocus.current = null;
    const active = document.activeElement;
    if (active !== document.body && active?.isConnected && !active.closest('[inert]')) return;
    const control = target === 'retry' ? galleryRetryRef.current : albumFunctionsRef.current;
    control?.focus({ preventScroll: target === 'functions' });
  }, [galleryPhase, gallerySettled]);
  const focusAlbumControlAfterRender = useFocusAfterRender();
  const actionSheetRef = React.useRef(null);
  const actionSheetLayerRef = React.useRef(null);

  React.useEffect(() => {
    setActionSheetOpen(false);
    setSearchOpen(false);
  }, [projectId]);

  React.useLayoutEffect(() => {
    if (!actionSheetOpen || !selectingGallery) return undefined;
    const layer = actionSheetLayerRef.current;
    const dock = albumFunctionsRef.current?.closest('nav');
    const updateDockInset = () => {
      if (dock) layer?.style.setProperty('--detail-actions-dock-inset',
        `${Math.max(0, window.innerHeight - dock.getBoundingClientRect().top)}px`);
    };
    updateDockInset();
    actionSheetRef.current?.querySelector('.detail-sheet-close')?.focus({ preventScroll: true });
    const observer = dock && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateDockInset) : null;
    observer?.observe(dock);
    window.addEventListener('resize', updateDockInset);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateDockInset);
      layer?.style.removeProperty('--detail-actions-dock-inset');
    };
  }, [actionSheetOpen, selectingGallery]);

  const closeActionSheet = () => {
    setActionSheetOpen(false);
    albumFunctionsRef.current?.focus({ preventScroll: true });
  };

  const handleActionSheetKey = event => {
    if (event.defaultPrevented || isComposingKey(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeActionSheet();
    } else if (event.key === 'Tab') cycleDialogTab(event, event.currentTarget);
  };

  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    document.body.classList.toggle('mamage-detail-actions-open', actionSheetOpen);
    return () => document.body.classList.remove('mamage-detail-actions-open');
  }, [actionSheetOpen]);


  React.useEffect(() => accessLost || readOnly ? undefined : photoPolling.attach(), [photoPolling, accessLost, readOnly]);

  const applyImportedSourceTitle = React.useCallback((sourceTitle) => {
    setProject((prev) => {
      const pendingTitle = prev?.meta?._pendingExternalImportTitle;
      const currentTitle = prev?.title ?? prev?.projectName ?? prev?.name;
      if (!pendingTitle || currentTitle !== pendingTitle || !sourceTitle) return prev;
      const meta = { ...prev.meta };
      delete meta._pendingExternalImportTitle;
      return { ...prev, title: sourceTitle, projectName: sourceTitle, name: sourceTitle, meta };
    });
  }, [setProject]);

  const uploadTimelineSections = React.useMemo(() => {
    const sourceProject = project;
    return normalizeTimelineSections(sourceProject?.timelineSections || sourceProject?.timeline_sections || []);
  }, [project]);

  const uploadTimelineEnabled = React.useMemo(() => {
    const sourceProject = project;
    const meta = sourceProject?.meta && typeof sourceProject.meta === 'object' ? sourceProject.meta : {};
    return Boolean(sourceProject?.timelineEnabled || sourceProject?.timeline_enabled || meta.timelineEnabled || uploadTimelineSections.length);
  }, [project, uploadTimelineSections]);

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

  const hasUnassignedStagedFiles = staged.some(row => !row.sectionId && !row.recovery);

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
    editGalleryRows(current => {
      const existingIndex = current.findIndex(meta => isVideoUploadPlaceholder(meta) && meta.clientUploadKey === fileKey);
      if (existingIndex >= 0) return current.map((meta, index) => index === existingIndex ? { ...meta, ...placeholderMeta } : meta);
      return state === 'failed' ? current : [placeholderMeta, ...current];
    });
  }, [editGalleryRows, staged]);

  const removeVideoUploadPlaceholder = React.useCallback((file) => {
    const fileKey = getUploadFileKey(file);
    if (!fileKey) return;
    editGalleryRows(current => {
      const next = current.filter(meta => !(isVideoUploadPlaceholder(meta) && meta.clientUploadKey === fileKey));
      return next.length === current.length ? current : next;
    });
  }, [editGalleryRows]);

  React.useLayoutEffect(() => {
    if (!accessLost) return;
    scrollAnchor.current = null;
    initialScroll.current = null;
    galleryFocus.current = null;
    clearSelection();
    setDeleteMode(false);
    setRecommendationReview(false);
    setViewerVisible(false);
    setViewerOpenerId(null);
    setViewerToneVisible(false);
    setViewerSeq(null);
    clearDirectMediaUrlCache();
    setPhotoInfo(new Map());
    setPhotoAdjustmentsMap({});
    setViewerFaceMap({});
    setViewerFaceErrorMap({});
    faceRead.invalidate();
    activeFaceRead.current?.abort();
    cancelPendingSelections();
    setAutoUploadFromCount(null);
    setUploadMode(false);
    setEditVisible(false);
    setTimelineEditVisible(false);
    setMoveSectionVisible(false);
    setAlbumTransfer(null);
    setAlbumTransferReceipt(null);
    setExternalImportVisible(false);
    setActivityAssetsFrom(null);
    setSimModalVisible(false);
    setActionSheetOpen(false);
    setFindMeOpen(false);
    setFindMePreview(null);
    closeFacePersonModalRef.current?.();
  }, [accessLost, clearSelection, faceRead, cancelPendingSelections]);

  const lastAlbumCopyReceipt = React.useRef(albumCopyReceipt);
  React.useEffect(() => {
    if (!albumCopyReceipt || lastAlbumCopyReceipt.current === albumCopyReceipt) return;
    lastAlbumCopyReceipt.current = albumCopyReceipt;
    if (String(albumCopyReceipt.targetProjectId) !== String(projectId)
      || (albumCopyReceipt.userId != null && Number(albumCopyReceipt.userId) !== Number(currentUser?.id))
      || (albumCopyReceipt.unitId !== undefined && Number(albumCopyReceipt.unitId || 0) !== Number(galleryUnitId || 0))) return;
    refreshAlbumSearch();
    void reloadGalleryFromServer().catch(() => {});
  }, [albumCopyReceipt, projectId, currentUser?.id, galleryUnitId, reloadGalleryFromServer, refreshAlbumSearch]);

  const importedPhotoCursor = React.useMemo(() => (importCursorRows || []).reduce((max, photo) => {
    const id = Number(photo?.id);
    return Number.isSafeInteger(id) ? Math.max(max, id) : max;
  }, 0), [importCursorRows]);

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
  }, [setProject]);

  const mergePhotoAnalysisResult = React.useCallback((photo) => {
    const photoId = getPhotoRecordId(photo);
    if (!photoId) return false;
    const semantic = extractPhotoSemantic(photo);
    const normalized = normalizePhotoForGallery(photo);

    rememberPhotoMetadata([photo]);

    if (normalized) {
      reconcileGalleryRows([photoId], meta => ({ ...meta, ...normalized.meta }));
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
  }, [rememberPhotoMetadata, reconcileGalleryRows]);

  const scheduleAnalysisPolling = React.useCallback(ids => {
    const pending = ids.filter(id => photoPolling.start('analysis', id, mergePhotoAnalysisResult));
    if (!pending.length) return;
    setPhotoAnalysisPendingMap(previous => {
      const changed = pending.filter(id => !previous[id]);
      return changed.length ? { ...previous, ...Object.fromEntries(changed.map(id => [id, true])) } : previous;
    });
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

    reconcileGalleryRows([photoId], meta => {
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
    return Boolean(playbackSrc);
  }, [reconcileGalleryRows]);

  const scheduleVideoPlaybackPolling = React.useCallback((id) => {
    photoPolling.start('playback', id, (photo) =>
      mergeVideoPlaybackResult(photo) || getVideoUploadState(photo) === 'failed');
  }, [photoPolling, mergeVideoPlaybackResult]);

  React.useEffect(() => {
    if (readOnly) return;
    const metas = Array.isArray(photoMetas) ? photoMetas : [];
    const pending = [];
    metas.forEach((meta) => {
      const photoId = getPhotoRecordId(meta);
      if (!photoId) return;
      const semantic = extractPhotoSemantic(meta);
      if (semantic.analysisPending && !semantic.hasAnalysis) {
        pending.push(photoId);
      }
      if (isVideoMeta(meta) && getVideoUploadState(meta) === 'processing') {
        scheduleVideoPlaybackPolling(photoId);
      }
    });
    scheduleAnalysisPolling(pending);
  }, [readOnly, photoMetas, scheduleAnalysisPolling, scheduleVideoPlaybackPolling]);

  const getPhotoSemanticState = React.useCallback((meta, fresh = false) => {
    const photoId = getPhotoRecordId(meta);
    const semantic = extractPhotoSemantic(meta);
    const known = fresh ? null : photoInfo.get(photoId);
    const description = String(known?.description ?? semantic.description).trim();
    const tags = known?.visibleTags ?? semantic.tags;
    const hasAnalysis = Boolean(description || tags.length);
    return {
      photoId,
      description,
      tags,
      hasAnalysis,
      aiStatus: semantic.aiStatus,
      failed: semantic.analysisFailed,
      pending: Boolean(photoId && (photoAnalysisPendingMap[photoId] || semantic.analysisPending) && !hasAnalysis)
    };
  }, [photoInfo, photoAnalysisPendingMap]);

  React.useEffect(() => {
    setUserPermissions(getPermissions());
  }, []);

  // ========== Upload / Edit / Selection handlers ==========
  const readActiveUploadRecovery = React.useCallback(() => {
    if (!recoveryScope || recoveryScope.token !== getToken()) return [];
    const workspace = tabWorkspaceHeaders(recoveryScope.token)?.['x-mamage-unit-id'] || 'legacy';
    return workspace === recoveryScope.workspace ? recoveryScope.read() : [];
  }, [recoveryScope]);

  const openUploadPicker = React.useCallback(() => {
    if (DISABLE_UPLOAD_FEATURE) {
      Toast.warning('上传功能已禁用');
      return;
    }
    const records = readActiveUploadRecovery();
    if (records === null) Toast.warning('浏览器存储不可用，刷新后无法恢复本次上传');
    setRecoveryRecords(records || []);
    setRecoveryHint('');
    setUploadMode(true);
  }, [DISABLE_UPLOAD_FEATURE, readActiveUploadRecovery]);

  const handleFilesSelected = React.useCallback(async (files, droppedSectionId) => {
    if (DISABLE_UPLOAD_FEATURE) {
      Toast.warning('上传功能已禁用');
      return;
    }
    if (uploadInFlight.current) {
      Toast.warning('正在上传，请等待完成');
      return;
    }
    const records = readActiveUploadRecovery();
    if (records?.length) {
      setRecoveryRecords(records);
      setRecoveryHint('请先核对或放弃上次上传，再添加新文件');
      setUploadMode(true);
      return;
    }
    const acceptedList = acceptedUploadFiles(files);
    if (!acceptedList.length) return;
    const fallbackSection = uploadTimelineSections.find((section) => section && section.id);
    const nextSectionId = String(droppedSectionId || selectedUploadSectionId || fallbackSection && fallbackSection.id || '');
    if (uploadTimelineEnabled && uploadTimelineSections.length && !nextSectionId) {
      Toast.warning('请先选择要上传的环节');
      setUploadMode(true);
      return;
    }
    if (uploadTimelineEnabled && nextSectionId && String(nextSectionId) !== String(selectedUploadSectionId || '')) {
      setSelectedUploadSectionId(nextSectionId);
    }
    setUploadMode(true);
    setUploadProgress(null);
    const added = await add(acceptedList, uploadTimelineEnabled && uploadTimelineSections.length ? nextSectionId : '');
    if (droppedSectionId && added) setAutoUploadFromCount(stagingFiles.length);
  }, [DISABLE_UPLOAD_FEATURE, selectedUploadSectionId, uploadTimelineEnabled, uploadTimelineSections, add, stagingFiles.length, readActiveUploadRecovery]);

  const recoverSelectedPhotos = React.useCallback(async (files) => {
    if (!recoveryScope || uploadInFlight.current || recoverySelection.current) return;
    const selection = {};
    recoverySelection.current = selection;
    setSelectingRecovery(true);
    setRecoveryHint('');
    try {
      const records = readActiveUploadRecovery();
      if (!records?.length) {
        setRecoveryHint('恢复记录已过期或不可用，请到原环节核对后再上传');
        return;
      }
      const used = new Set(staged.map(row => row.recovery?.id));
      const photos = acceptedUploadFiles(files).filter(file => !isVideoFile(file));
      const matched = await matchPhotoUploadFiles(photos, records, used);
      if (recoverySelection.current !== selection || getToken() !== recoveryScope.token) return;
      for (const { file, record } of matched) {
        if (recoverySelection.current !== selection) return;
        await add([file], record.section, false, record);
      }
      if (matched[0]?.record.section) setSelectedUploadSectionId(matched[0].record.section);
      if (matched.length !== files.length) {
        setRecoveryHint('未匹配、已选过或已确认的文件未加入恢复，请重新选择待核对的原照片');
      }
      setUploadProgress(null);
    } finally {
      if (recoverySelection.current === selection) {
        recoverySelection.current = null;
        setSelectingRecovery(false);
      }
    }
  }, [add, recoveryScope, readActiveUploadRecovery, staged]);

  const discardPhotoRecovery = React.useCallback(async (visibleIds) => {
    if (uploadInFlight.current || selectingRecovery || getToken() !== recoveryScope?.token) return;
    if (!window.confirm('请先在原相册核对这些照片。放弃后，同一浏览器的其他标签页也会清除这些待核对记录。仍在上传的记录会保留。')) return;
    const selectedIds = new Set(visibleIds ?? recoveryRecords.map(item => item.id));
    if (!(await recoveryScope.discard(selectedIds))) {
      const active = readActiveUploadRecovery()?.some(item => item.active && selectedIds.has(item.id));
      Toast.warning(active ? '还有照片正在上传或等待确认，请稍后再清除恢复记录' : '无法清除恢复记录，请检查浏览器存储权限');
      return;
    }
    clear();
    setRecoveryRecords([]);
    setRecoveryHint('');
    setUploadProgress(null);
  }, [clear, readActiveUploadRecovery, recoveryRecords, recoveryScope, selectingRecovery]);

  const cancelUpload = React.useCallback(() => {
    recoverySelection.current = null;
    setSelectingRecovery(false);
    setRecoveryRecords([]);
    setRecoveryHint('');
    clear();
    setAutoUploadFromCount(null);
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

  const performUploadGroups = React.useCallback(async (groupedFiles, filesForProgress, fromStaging = false, recoveryFiles) => {
    if (!isAlbumReady() || !projectId || uploadInFlight.current) return;
    const uploadScope = photoUploadScope(uploadScopeGuard.current?.signal);
    if (uploadScope.token !== albumSessionToken || (uploadScope.workspace || 'legacy') !== String(galleryUnitId || 'legacy')
        || uploadScope.signal?.aborted) {
      Toast.warning('上传身份已切换，请回到原账号和工作区重试');
      return;
    }
    uploadInFlight.current = true;
    setUploading(true);
    setUploadProgress(createInitialUploadProgress(filesForProgress));
    let autoCollapsedUpload = false;
    const shouldAutoCollapseForVideoProcessing = filesForProgress.length > 0 && filesForProgress.every((file) => isVideoMeta(file));
    const insertedIds = new Set();
    try {
      const handleProgress = (event) => {
        if (!isCurrentUploadScope(uploadScope)) return;
        if (event && event.phase === 'video-processing') {
          if (!hasAlbumSearch()) upsertVideoUploadPlaceholder(event, 'processing');
          if (shouldAutoCollapseForVideoProcessing) {
            autoCollapsedUpload = true;
            setUploadMode(false);
          }
        } else if (event?.phase === 'failed' && !hasAlbumSearch()) {
          upsertVideoUploadPlaceholder(event, 'failed');
        }
        setUploadProgress((prev) => reduceUploadProgress(prev, event));
      };
      const results = await uploadFileGroups(groupedFiles, { projectId, onProgress: handleProgress,
        onReceipts: photos => mergeUploadReceipts(photos.filter(photo => !isVideoMeta(photo)), insertedIds),
        recoveryScope, recoveryRecords: recoveryFiles, uploadScope });
      if (!isCurrentUploadScope(uploadScope)) return;
      const saved = recoveryScope?.read();
      const remainingIds = saved && new Set(saved.map(record => record.id));
      const remainingRecovery = remainingIds
        ? recoveryRecords.filter(record => remainingIds.has(record.id)) : recoveryRecords;
      setRecoveryRecords(remainingRecovery);
      const succeeded = results.filter(row => row.status === 'fulfilled');
      const failed = results.filter(row => row.status === 'rejected');
      if (!fromStaging && failed.length) {
        const failedFiles = new Set(failed.map(row => row.file));
        for (const [sectionId, files] of groupedFiles) {
          await add(files.filter(file => failedFiles.has(file)), sectionId, false);
        }
      }
      if (!isCurrentUploadScope(uploadScope)) return;
      const remaining = applyResults(results);
      if (remaining || remainingRecovery.length) setUploadMode(true);
      else cancelUpload();
      if (!failed.length) Toast.success('上传成功');
      else if (failed.some(row => row.error?.uploadRecoveryMismatch)) {
        setRecoveryHint('照片与原上传不符或恢复记录已失效，请重新选择原文件或到原环节核对');
      } else if (!failed.some(row => row.error?.uploadCompletionUnknown)) {
        if (!succeeded.length) Toast.error(failed[0].error?.userMessage || '上传失败，可重试');
        else Toast.warning(`成功 ${succeeded.length} 个，${failed.length} 个可重试`);
      }

      if (succeeded.length > 0) {
        if (!hasAlbumSearch()) {
          for (const { file } of succeeded) {
            if (isVideoFile(file)) removeVideoUploadPlaceholder(file);
          }
        }
        const uploadedPhotos = succeeded.map(row => row.photo).filter(photo =>
          String(photo?.projectId) === String(projectId) && getPhotoRecordId(photo));
        mergeUploadReceipts(uploadedPhotos, insertedIds);
        if (!hasAlbumSearch()) scheduleAnalysisPolling(uploadedPhotos.map(getPhotoRecordId));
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
  mergeUploadReceipts,
  upsertVideoUploadPlaceholder,
  removeVideoUploadPlaceholder,
  scheduleAnalysisPolling,
  reloadGalleryFromServer, hasAlbumSearch, isAlbumReady, recoveryScope, recoveryRecords, albumSessionToken, galleryUnitId]
  );

  const confirmUpload = React.useCallback(async () => {
    if (DISABLE_UPLOAD_FEATURE) {
      Toast.warning('上传功能已禁用');
      return;
    }
    if (isCheckingFiles() || !stagingFiles.length || !projectId) return;
    if (uploadTimelineEnabled && uploadTimelineSections.length && hasUnassignedStagedFiles) {
      Toast.warning('还有照片未选择所属环节');
      return;
    }
    const groupedFiles = stagedFilesBySection(staged, uploadTimelineEnabled && uploadTimelineSections.length);
    await performUploadGroups(groupedFiles, stagingFiles, true,
      new Map(staged.filter(row => row.recovery).map(row => [row.file, row.recovery])));
  }, [
  stagingFiles,
  staged,
  isCheckingFiles,
  projectId,
  DISABLE_UPLOAD_FEATURE,
  uploadTimelineEnabled,
  uploadTimelineSections,
  hasUnassignedStagedFiles,
  performUploadGroups]
  );

  // 仅拖到具体环节且确实新增文件时，才在暂存更新后确认整批。重复文件不能触发上传。
  React.useEffect(() => {
    if (autoUploadFromCount === null || checkingFiles) return;
    setAutoUploadFromCount(null);
    if (stagingFiles.length > autoUploadFromCount && !staged.some(row => row.needsReceipt)) confirmUpload();
  }, [autoUploadFromCount, checkingFiles, staged, stagingFiles.length, confirmUpload]);

  const openEdit = React.useCallback(() => {
    if (!canEditAlbumInfo) return;
    const p = project || {};
    editOriginal.current = p;
    setEditTitle(p.title || p.projectName || p.name || '');
    setEditDescription(p.description || '');
    setEditEventDate(eventDateKey(p.eventDate || p.date));
    setEditTags(readAlbumTags(p));
    setEditVisible(true);
  }, [project, canEditAlbumInfo]);

  const saveEdit = React.useCallback(async () => {
    if (!isAlbumReady() || !canEditAlbumInfo) return Toast.warning('只能修改自己创建或获共同编辑授权的相册');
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
    refreshAfterAlbumEdit, canEditTags, canUpdateProject, onBack, isAlbumReady, setProject]);

  const updateTimelineRows = React.useCallback(update => {
    setProject(previous => {
      const album = previous;
      if (!album) return previous;
      const rows = normalizeTimelineSections(album.timelineSections || album.timeline_sections || []);
      return {...album, timelineSections:update(rows)};
    });
  }, [setProject]);

  const assignSection = React.useCallback(async (items, sectionId) => {
    if (!isAlbumReady() || assigningSection) return false;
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
      reconcileGalleryRows(moved, meta => ({ ...meta, timelineSectionId:sectionId ?? '', timelineSectionName:sectionName }));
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
  }, [assigningSection, canEditItem, uploadTimelineSections, reconcileGalleryRows, refreshAfterAlbumEdit, isAlbumReady]);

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
    if (!isAlbumReady() || !canUploadPhotos) {Toast.warning('当前账号没有上传权限');return;}
    if (uploading) {Toast.warning('正在上传中，请稍候再拖入');return;}
    if (isCheckingFiles()) { Toast.warning('正在检查所选文件，请稍候'); return; }
    const records = readActiveUploadRecovery();
    if (records?.length) {
      setRecoveryRecords(records);
      setRecoveryHint('请先核对或放弃上次上传，再拖入新文件');
      setUploadMode(true);
      return;
    }
    const accepted = acceptedUploadFiles(e.dataTransfer?.files);
    if (!accepted.length) return;
    const key = uploadTimelineEnabled && uploadTimelineSections.length ? String(sectionId || '') : '';
    // 直接拖拽（未打开上传弹窗）也自动弹开上传界面，展示完整加载/进度面板；
    // 成功后 performUploadGroups→cancelUpload 会自动关闭，失败则保留弹窗展示失败明细。
    if (uploadTimelineEnabled && uploadTimelineSections.length) setSelectedUploadSectionId(key);
    setUploadMode(true);
    performUploadGroups(new Map([[key, accepted]]), accepted);
  }, [isMobile, canUploadPhotos, uploading, uploadTimelineEnabled, uploadTimelineSections, performUploadGroups, isAlbumReady, readActiveUploadRecovery, isCheckingFiles]);

  React.useEffect(() => {directFileDropRef.current = handleDirectFileDrop;}, [handleDirectFileDrop]);

  // 拖拽照片放到左侧环节导航：批量移入该环节（未归类=移出）；拖入系统文件则直接上传到该环节
  const handleRailDrop = React.useCallback(async (e, group) => {
    if (!isAlbumReady()) return;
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
  }, [assigningSection, assignSection, handleDirectFileDrop, photoMetas, isAlbumReady]);

  // 弹窗打开时禁用相册页的整页拖放，避免弹窗空白处或遮罩触发未归类上传。
  React.useEffect(() => {
    if (isMobile) {
      fileDragDepthRef.current = 0;
      setFileDragActive(false);setDragActive(false);setRailDropKey(null);
      return undefined;
    }
    if (!canUploadPhotos || typeof window === 'undefined') return undefined;
    const hasFiles = (e) => isExternalFileDrag(e.dataTransfer);
    const onEnter = (e) => {
      if (uploadMode || !hasFiles(e)) return;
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
        if (!uploadMode && !insideZone && directFileDropRef.current) {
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
  }, [canUploadPhotos, isMobile, uploadMode]);

  const handleDeleteProject = React.useCallback(() => {
    if (!canDeleteProject || deletingProject) return;
    if (!projectId) return Toast.warning('无效的项目ID');
    Modal.confirm({
      title: '确认删除相册',
      okText: '删除相册',
      okButtonProps: { type: 'danger' },
      content: '删除后将不可恢复，且可能同时删除关联照片。确定要删除该相册吗？',
      onOk: async () => {
        if (!isAlbumReady()) return;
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
  }, [projectId, onBack, canDeleteProject, deletingProject, shareUnitId, isAlbumReady]);

  const recommendationVisible = actionSheetOpen || recommendationReview;
  const recommendationScope = React.useMemo(() => recommendationVisible
    ? albumRecommendationScope(mediaFilteredIndexes, photoMetas, photoInfo,
      meta => photoAnalysisPendingMap[getPhotoRecordId(meta)] || extractPhotoSemantic(meta).analysisPending)
    : null, [recommendationVisible, mediaFilteredIndexes, photoMetas, photoInfo, photoAnalysisPendingMap]);
  const recommendationIndexes = recommendationScope?.indexes ?? EMPTY_REVIEW_PHOTOS;
  const canSelectRecommendations = albumReady && recommendationReview && !readOnly && canUploadPhotos;
  const reviewSelection = useAlbumSelection(canSelectRecommendations ? photoMetas : EMPTY_REVIEW_PHOTOS,
    getPhotoRecordId, canSelectRecommendations ? recommendationIndexes : undefined);
  const { selectedMap: reviewSelectedMap, toggleSelection: toggleReviewSelection, clearSelection: clearReviewSelection } = reviewSelection;
  React.useEffect(() => {
    if (accessLost) clearReviewSelection();
  }, [accessLost, clearReviewSelection]);
  const reviewScopeLabel = [
    searchKeywordTrimmed ? '已加载的检索结果' : onlyOwnUploads ? null : '本活动',
    onlyOwnUploads ? '我上传的' : null,
    mediaFilter === 'video' ? '仅视频' : mediaFilter === 'image' ? '仅照片' : null,
  ].filter(Boolean).join(' · ');
  const reviewLoading = loading || searching && !images.length;
  const startRecommendationReview = () => {
    if (!isAlbumReady()) return;
    reviewSelection.clearSelection();
    setReviewRenderLimit(GALLERY_INITIAL_RENDER_LIMIT);
    setActionSheetOpen(false);
    setRecommendationReview(true);
  };
  const exitRecommendationReview = () => {
    reviewSelection.clearSelection();
    setRecommendationReview(false);
    focusAlbumControlAfterRender(() => albumFunctionsRef.current, { preventScroll: true });
  };
  const galleryIndexes = recommendationReview ? recommendationIndexes : mediaFilteredIndexes;
  const showGalleryAiLabels = showAILabels || recommendationReview;

  const allSelected = mediaFilteredIndexes.length > 0 && mediaFilteredIndexes.every(index => selectedMap[index]);

  const toggleOwnUploadFilter = React.useCallback(() => {
    setOnlyOwnUploads(!onlyOwnUploads);
    setActionSheetOpen(false);
  }, [onlyOwnUploads, setOnlyOwnUploads]);

  const toggleDeleteMode = React.useCallback(() => {
    if (!isAlbumReady()) return;
    setActionSheetOpen(false);
    setDeleteMode(!deleteMode);
    if (deleteMode) clearSelection();
  }, [deleteMode, clearSelection, isAlbumReady]);

  const toggleSelect = React.useCallback(index => toggleSelection([index]), [toggleSelection]);
  const toggleSelectAll = () => { if (isAlbumReady()) toggleSelection(mediaFilteredIndexes); };
  const selectOwnUploads = () => replaceSelection(mediaFilteredIndexes.filter(index => canDeleteItem(photoMetas[index])));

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
        if (!isAlbumReady()) return;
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
          if (removed.size) reconcileGalleryRows(removed, () => null);
          refreshAlbumSearch();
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
  }, [selectedIndexes, photoMetas, canDeleteItem, DISABLE_DELETE_FEATURE, reconcileGalleryRows, reloadGalleryFromServer, clearSelection, isAlbumReady, refreshAlbumSearch]);

  // ========== Download helpers ==========

  const openAlbumTransfer = (review = false) => {
    if (!isAlbumReady() || (review && !canSelectRecommendations)) return;
    const indexes = review ? reviewSelection.selectedIndexes : selectedIndexes;
    const selection = indexes.map(index => photoMetas[index]);
    const prepared = prepareAlbumPhotoSelection(selection.map(meta => meta && ({
      id: getPhotoRecordId(meta), title: meta.title || meta.originalFilename || meta.name, mediaType: isVideoMeta(meta) ? 'video' : 'image'
    })));
    if (!prepared.photoIds.length) return Toast.warning('请选择已入库的照片，此操作不支持视频');
    const ids = new Set(prepared.photoIds);
    const unitId = shareUnitId || currentUser?.activeUnitId || null;
    const allowMove = canDeletePhotos && Number(project?.unitId || 0) === Number(unitId || 0) &&
      selection.filter(meta => !isVideoMeta(meta) && ids.has(Number(getPhotoRecordId(meta)))).every(canDeleteItem);
    setAlbumTransfer({ ...prepared, unitId, allowMove, review });
  };

  const handleAlbumTransferComplete = receipt => {
    const { mode, photoIds, sourcePhotoIds } = receipt;
    setAlbumTransferReceipt(receipt);
    const hasRemainingBatch = sourcePhotoIds.length < albumTransfer.photoIds.length;
    if (hasRemainingBatch) {
      const completed = new Set(sourcePhotoIds);
      const indexes = albumTransfer.review ? reviewSelection.selectedIndexes : selectedIndexes;
      const replace = albumTransfer.review ? reviewSelection.replaceSelection : replaceSelection;
      replace(indexes.filter(index => !completed.has(Number(getPhotoRecordId(photoMetas[index])))));
    } else if (albumTransfer.review) {
      reviewSelection.clearSelection();
    } else {
      setDeleteMode(false);
      clearSelection();
    }
    if (mode !== 'move') return;
    reconcileGalleryRows(photoIds, () => null);
    setSimGroups(null);
    setSimPhotos({});
    clearDirectMediaUrlCache();
    if (hasAlbumSearch()) {
      refreshAlbumSearch({ keepLoadedPages: hasRemainingBatch });
    } else {
      reloadGalleryFromServer().catch(() => {});
    }
  };

  const getDownloadAdjustmentForMeta = React.useCallback((meta) => {
    const photoId = getPhotoRecordId(meta);
    return normalizePhotoAdjustments(photoId && photoAdjustmentsMap[photoId] || meta?.adjustments || DEFAULT_PHOTO_ADJUSTMENTS);
  }, [photoAdjustmentsMap]);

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
    const video = isVideoMeta(meta);
    const source = meta?.originalSrc || meta?.url || meta?.thumbSrc || images[index];
    const file = video ? videoFileSource(source, getVideoPlaybackCandidate(meta)) : {url:source};
    const url = file?.url;
    if (!url) throw new Error('无法获取媒体资源');
    const adjustments = options.adjustments || getDownloadAdjustmentForMeta(meta);
    const baseName = albumDownloadBase(meta, index, project);

    if (video || options.forceOriginal || isDefaultPhotoAdjustments(adjustments)) {
      const photoId = getPhotoRecordId(meta);
      await downloadOriginalMedia({ photoId, url, filename: mediaDownloadName(baseName, file, video ? '.mp4' : '.jpg'), forceOriginal: !video && options.forceOriginal });
      return { rendered: false, playback: file.variant === 'playback' };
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
  project,
  canvasToBlob,
  fetchDownloadPixelSource,
  fetchRenderedPhotoBlob,
  getDownloadAdjustmentForMeta,
  images]
  );

  const downloadOne = React.useCallback(async (index, options) => {
    if (!isAlbumReady()) return;
    const meta = photoMetas?.[index];
    try {
      const result = await downloadRenderedPhoto(meta, index, options);
      if (isVideoMeta(meta)) Toast.success(result.playback ? '已开始下载视频播放版' : '已开始下载视频');
      else Toast.success(result.rendered ? '已下载调色后的照片' : '已开始下载原图');
    } catch (error) {
      Toast.error(error?.message || '下载失败');
    }
  }, [isAlbumReady, photoMetas, downloadRenderedPhoto]);

  const packDownloadSelected = React.useCallback(() => {
    if (!isAlbumReady()) return;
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
      onOk: () => downloadOne(selectedIndexes[0])
    });
  }, [selectedIndexes, downloadOne, photoMetas, isAlbumReady]);

  const resolvedProject = project;

  const photographerCredit = React.useMemo(() => {
    const rows = [resolvedProject?.photos, resolvedProject?.images, resolvedProject?.gallery].find(Array.isArray) || [];
    const byId = new Map();
    for (const row of rows) {
      const id = getPhotoRecordId(row);
      if (id) byId.set(id, row);
    }
    return photo => {
      const original = byId.get(getPhotoRecordId(photo));
      const name = albumPhotographerName(photo) || albumPhotographerName(original);
      if (name) return name;
      const id = photo?.photographerId || photo?.photographer_id || original?.photographerId || original?.photographer_id
        || (typeof photo?.photographer === 'number' && photo.photographer) || (typeof original?.photographer === 'number' && original.photographer);
      return id ? `摄影师 #${id}` : '';
    };
  }, [resolvedProject]);

  const title = resolvedProject?.title ?? resolvedProject?.projectName ?? resolvedProject?.name ?? '未命名项目';
  const subtitle = resolvedProject?.subtitle ?? resolvedProject?.tagline ?? resolvedProject?.category ?? '';
  const description = resolvedProject?.description ?? resolvedProject?.intro ?? '';
  const shareLineage = Array.isArray(resolvedProject?.meta?.shareLineage) ? resolvedProject.meta.shareLineage : [];
  const latestShare = shareLineage[shareLineage.length - 1];
  const originLabel = [latestShare?.organizationName, latestShare?.unitName].filter(Boolean).join(' / ');
  const tags = React.useMemo(() => readAlbumTags(resolvedProject), [resolvedProject]);

  // compute display dates: start (event) and created
  const startRaw = resolvedProject?.eventDate ?? resolvedProject?.startDate ?? resolvedProject?.date ?? resolvedProject?.shootDate ?? null;
  const createdRaw = resolvedProject?.createdAt ?? resolvedProject?.created_at ?? null;
  const updatedRaw = resolvedProject?.updatedAt ?? resolvedProject?.updated_at ?? resolvedProject?.modifiedAt ?? resolvedProject?.modified_at ?? null;
  const date = resolvedProject?.date ?? resolvedProject?.shootDate ?? resolvedProject?.updatedAt ?? resolvedProject?.createdAt ?? '';

  const startText = eventDateKey(startRaw);
  const createdText = localMinute(createdRaw);
  const updatedText = localMinute(updatedRaw);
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

  const useTimelineGallery = Boolean(uploadTimelineEnabled && uploadTimelineSections.length && !searchKeywordTrimmed && !recommendationReview);
  const browseSearchResults = Boolean(albumSearchOptions && !recommendationReview);
  // Search is already paginated by the server. Keep loaded results scrollable in
  // one window, including the first row of a newly loaded page.
  const virtualSearchResults = browseSearchResults && (albumSearch.hasMore || images.length > GALLERY_INITIAL_RENDER_LIMIT);
  const visiblePhotoCount = useTimelineGallery || browseSearchResults ? galleryIndexes.length
    : Math.min(galleryIndexes.length, Math.max(GALLERY_INITIAL_RENDER_LIMIT, recommendationReview ? reviewRenderLimit : galleryRenderLimit));
  const visiblePhotoItems = React.useMemo(
    () => galleryIndexes.
    slice(0, visiblePhotoCount).
    map((idx) => ({ src: images[idx], idx })).
    filter((item) => !!item.src),
    [galleryIndexes, visiblePhotoCount, images]
  );
  const focusIndex = React.useMemo(() => focusPhotoId ? mediaFilteredIndexes.find(index =>
    String(getPhotoRecordId(photoMetas[index]) || '') === focusPhotoId) : undefined,
  [focusPhotoId, mediaFilteredIndexes, photoMetas]);
  const anchorId = scrollAnchor.current?.id;
  const anchorIndex = anchorId ? galleryIndexes.find(index =>
    String(getPhotoRecordId(photoMetas[index]) || '') === anchorId) : undefined;
  const hasMoreGalleryPhotos = visiblePhotoCount < galleryIndexes.length;
  React.useEffect(() => {
    if (!focusPhotoId || gallerySettled || viewerVisible || initialOpenPhotoId) return undefined;
    const cancel = () => {
      consumePhotoFocusIntent(projectId, focusPhotoId);
      setFocusPhotoId(previous => previous === focusPhotoId ? null : previous);
    };
    const events = ['pointerdown', 'wheel', 'touchstart', 'keydown'];
    for (const event of events) window.addEventListener(event, cancel, { capture: true, passive: true });
    return () => { for (const event of events) window.removeEventListener(event, cancel, true); };
  }, [focusPhotoId, projectId, gallerySettled, viewerVisible, initialOpenPhotoId]);
  React.useEffect(() => {
    if (!focusPhotoId || !gallerySettled || String(project?.id || '') !== String(projectId)) return undefined;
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
    const position = mediaFilteredIndexes.indexOf(focusIndex);
    if (position < 0) {
      Toast.warning('这张照片不在当前可见相册中');
      finish();
      return undefined;
    }
    if (position >= visiblePhotoCount) {
      setGalleryRenderLimit((previous) => Math.max(previous, position + 1));
      return undefined;
    }
    if (!galleryRef.current) return undefined;
    photoFocusControllerRef.current = { cleanup: focusPhotoCard(galleryRef.current, focusPhotoId, finish, setHighlightedPhotoId) };
    return undefined;
  }, [focusPhotoId, gallerySettled, project, projectId, viewerVisible, initialOpenPhotoId, mediaFilter, onlyOwnUploads,
  searchKeywordTrimmed, mediaFilteredIndexes, visiblePhotoCount, focusIndex,
  setGalleryRenderLimit, setMediaFilter, setOnlyOwnUploads, setSearchKeyword]);
  const timelineIndex = React.useMemo(() => {
    if (!useTimelineGallery) return null;
    const indexesBySection = new Map(uploadTimelineSections.filter(section => section.id).map(section => [section.id, []]));
    indexesBySection.set('', []);
    const sectionByIndex = [];
    // Include every loaded, filtered row. The render window only controls which cards are mounted.
    for (const index of mediaFilteredIndexes) {
      const id = getPhotoTimelineSectionId(photoMetas[index]);
      const sectionId = indexesBySection.has(id) ? id : '';
      indexesBySection.get(sectionId).push(index);
      sectionByIndex[index] = sectionId;
    }
    return { indexesBySection, sectionByIndex };
  }, [useTimelineGallery, uploadTimelineSections, mediaFilteredIndexes, photoMetas]);

  const selectedTimelineCounts = React.useMemo(() => {
    const counts = new Map();
    if (!selectingGallery || !timelineIndex) return counts;
    for (const index of Object.keys(selectedMap)) {
      const sectionId = timelineIndex.sectionByIndex[index];
      if (sectionId !== undefined) counts.set(sectionId, (counts.get(sectionId) || 0) + 1);
    }
    return counts;
  }, [selectingGallery, timelineIndex, selectedMap]);

  const timelineGalleryGroups = React.useMemo(() => {
    if (!timelineIndex) return [];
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
    for (const item of visiblePhotoItems) {
      const target = byId.get(timelineIndex.sectionByIndex[item.idx]) || uncategorized;
      target.items.push(item);
    }
    // Keep configured sections even when they have no photos.
    return [...groups, ...(timelineIndex.indexesBySection.get('').length ? [uncategorized] : [])];
  }, [timelineIndex, uploadTimelineSections, visiblePhotoItems, projectId]);

  // Consume the report lookup once. On back/forward the normal scroll restoration takes over.
  const [activitySection, setActivitySection] = useNavigationState('activitySection', null);
  React.useEffect(() => {
    if (!activitySection || String(activitySection.projectId) !== String(projectId) || !gallerySettled) return;
    const target = timelineGalleryGroups.find(group => String(group.id) === String(activitySection.sectionId));
    const first = target && timelineIndex.indexesBySection.get(target.id)?.[0];
    const position = first == null ? -1 : galleryIndexes.indexOf(first);
    if (position >= visiblePhotoCount) {
      setGalleryRenderLimit(limit => Math.max(limit, position + 1));
      return;
    }
    const frame = requestAnimationFrame(() => {
      const section = target && document.getElementById(target.domId);
      if (section) {
        section.focus({ preventScroll: true });
        section.scrollIntoView({ block: 'start' });
      } else {
        Toast.warning('关联环节暂不可用，请在活动资料中核对');
      }
      setActivitySection(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [activitySection, projectId, gallerySettled, timelineGalleryGroups, timelineIndex, galleryIndexes,
    visiblePhotoCount, setGalleryRenderLimit, setActivitySection]);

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
  const detailSearchVisible = !accessLost && Boolean(searchOpen || searching || searchError || searchKeywordTrimmed);
  const mediaFilterLabel = mediaFilter === 'video' ? '视频' : mediaFilter === 'image' ? '照片' : '全部';
  const compactCountText = !albumReady ? `已显示 ${visiblePhotoCount} 项，整册尚未加载完成` : onlyOwnUploads ?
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
    if (!canBrowse) {
      onProjectHeaderChange({ id: projectId, title: accessLost ? '相册不可访问' : '',
        subtitle: '', description: '', originLabel: '', count: undefined, createdText: '', updatedText: '', tags: [], coverSrc: '' });
      return;
    }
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
  }, [onProjectHeaderChange, canBrowse, accessLost, projectId, title, subtitle, description, originLabel, count, createdText, updatedText, tags, coverSrc]);
  React.useEffect(() => () => {
    if (typeof onProjectHeaderChange === 'function') onProjectHeaderChange(null);
  }, [onProjectHeaderChange]);
  const loadMoreGalleryPhotos = React.useCallback(() => {
    const setLimit = recommendationReview ? setReviewRenderLimit : setGalleryRenderLimit;
    setLimit((prev) => Math.min(
      galleryIndexes.length,
      Math.max(GALLERY_INITIAL_RENDER_LIMIT, prev + GALLERY_RENDER_BATCH_SIZE)
    ));
  }, [galleryIndexes.length, recommendationReview, setGalleryRenderLimit]);

  const ratioFor = React.useCallback((src, index) => loadedRatios[`${index}|${src}`] || metadataAspectRatio(photoMetas[index]),
    [loadedRatios, photoMetas]);

  const searchStationFooter = Boolean(showPhotoStationAction && searchKeywordTrimmed && stationSelectionRef && !readOnly && !recommendationReview);
  const renderGalleryWindow = (items, timeline = false) => {
    const masonry = galleryMode === 'masonry' && !searchKeywordTrimmed;
    const estimatedSize = gallerySettled ? images.length
      : Math.max(images.length, Number(project?.photoPage?.total ?? count) || 0);
    // Keep compact albums in normal document flow, including photos in distant sections.
    if (!virtualSearchResults && estimatedSize <= NATIVE_GALLERY_LIMIT) {
      if (masonry) return <AlbumMasonry items={items} columns={masonryColumns}
        ratioFor={ratioFor} renderItem={renderPhotoItem} timeline={timeline} />;
      const cards = items.map(({ src, idx }) => renderPhotoItem(src, idx));
      return timeline ? <div className="detail-timeline-grid">{cards}</div> : cards;
    }
    const className = masonry ? `detail-masonry-columns${timeline ? ' detail-timeline-masonry' : ''}`
      : timeline ? 'detail-timeline-grid' : 'album-photo-window--flat';
    // Tiny sections get a reachable keyboard entry during the initial browse. Keep the
    // same window component when more cards arrive so an active card can stay mounted.
    const showAll = timeline && visiblePhotoCount <= GALLERY_INITIAL_RENDER_LIMIT * 2 &&
      items.length <= NATIVE_TIMELINE_SECTION_LIMIT;
    return <AlbumPhotoWindow items={items} renderItem={renderPhotoItem} className={className}
      footerHeight={searchStationFooter ? SEARCH_STATION_FOOTER_HEIGHT : 0}
      columns={masonry ? masonryColumns : undefined} ratioFor={masonry ? ratioFor : undefined}
      focusIndex={focusIndex} anchorIndex={anchorIndex} openerIndex={viewerOpenerIndex} showAll={showAll} />;
  };

  React.useEffect(() => {
    if (loading || error || !hasMoreGalleryPhotos) return undefined;
    const target = galleryMoreRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        loadMoreGalleryPhotos();
      }
    }, { rootMargin: '700px 0px 900px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [loading, error, hasMoreGalleryPhotos, loadMoreGalleryPhotos]);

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
    if (isVideoMeta(meta)) {
      // 优先 web 转码产物；仍在转码中的新上传不回退（由占位 UI 呈现），
      // 存量视频无 playback 时回退原始文件，保持可播。
      const playback = getVideoPlaybackCandidate(meta);
      if (playback && !isImageUrl(playback)) return playback;
      if (getVideoUploadState(meta)) return '';
      return videoFileSource(meta.originalSrc)?.url || videoFileSource(meta.url)?.url || '';
    }
    if (showOriginal) return meta.originalSrc || meta.url || meta.thumbSrc || images[index] || '';
    return meta.thumbSrc || images[index] || meta.originalSrc || meta.url || '';
  }, [photoMetas, images]);

  const viewerRow = photoMetas[viewerIndex] ?? null;
  const currentViewerPhotoId = getPhotoRecordId(viewerRow);
  const viewerInfoOpen = viewerDetailsVisible && !viewerToneVisible && !viewerToneLoading;
  const { photo: freshViewerPhoto, denied: viewerDetailDenied, apply: applyViewerMetadata } = useViewerPhotoDetails({
    visible: viewerVisible && !readOnly && canBrowse, open: viewerInfoOpen,
    photoId: currentViewerPhotoId, read: albumReads.photo, analysisStatus: viewerRow?.aiStatus ?? viewerRow?.ai_status,
  });
  const viewerInfo = photoInfo.get(currentViewerPhotoId);
  const currentViewerMeta = React.useMemo(() => {
    const snapshot = viewerInfo ? { ...viewerRow, ...viewerInfo } : viewerRow;
    if (!freshViewerPhoto) return snapshot;
    return {
      ...snapshot, ...freshViewerPhoto,
      ...(Object.hasOwn(freshViewerPhoto, 'description') && { desc: freshViewerPhoto.description }),
      ...(Object.hasOwn(freshViewerPhoto, 'tags') && { visibleTags: undefined }),
    };
  }, [viewerRow, viewerInfo, freshViewerPhoto]);
  React.useLayoutEffect(() => {
    if (!viewerVisible || viewerDetailDenied || !currentViewerPhotoId) return;
    const controller = new AbortController();
    activeFaceRead.current = controller;
    return () => { controller.abort(); activeFaceRead.current = null; };
  }, [viewerVisible, viewerDetailDenied, currentViewerPhotoId, projectId]);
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
    if (readOnly || !viewerVisible || viewerDetailDenied || !viewerInfoOpen || !currentViewerIsVideo || !currentViewerPhotoId || !videoNeedsTranscript) return;
    scheduleVideoSemanticPolling(currentViewerPhotoId);
    return () => photoPolling.cancel('transcript', currentViewerPhotoId);
  }, [readOnly, viewerVisible, viewerDetailDenied, viewerInfoOpen, currentViewerIsVideo, currentViewerPhotoId, videoNeedsTranscript, photoPolling, scheduleVideoSemanticPolling]);

  const seekViewerVideo = React.useCallback(seconds => {
    const video = viewerVideoRef.current;
    if (!video) return;
    const target = Math.max(0, Number(seconds) || 0);
    pendingVideoSeek.current = { video, photoId: currentViewerPhotoId, target };
    if (seekMediaTime(video, target)) pendingVideoSeek.current = null;
    video.play()?.catch(() => {});
  }, [currentViewerPhotoId]);
  const viewerMediaScope = React.useMemo(() => ({
    userId: uploadUserId, organizationId: uploadOrgId, unit: workspaceHeaders(galleryUnitId)['x-mamage-unit-id'],
  }), [uploadUserId, uploadOrgId, galleryUnitId]);
  const viewerPlayback = currentViewerIsVideo && getVideoPlaybackCandidate(viewerRow);
  const viewerDirectMedia = useViewerDirectMedia({
    enabled: canBrowse && !readOnly && viewerVisible && !viewerDetailDenied,
    photoId: currentViewerPhotoId,
    variant: currentViewerIsVideo ? (viewerPlayback && !isImageUrl(viewerPlayback) ? 'playback' : 'original')
      : viewerShowOriginal ? 'original' : 'thumb',
    proxySrc: viewerVisible ? getViewerTargetSrc(viewerIndex, viewerShowOriginal) : '',
    scope: viewerMediaScope, isGalleryDenied, videoRef: currentViewerIsVideo ? viewerVideoRef : undefined,
  });
  const viewerAccessDenied = viewerDetailDenied || viewerDirectMedia.denied;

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

  const viewerToneButtonRef = React.useRef(null);
  const restoreToneButtonFocus = React.useRef(false);
  const closeToneEditor = React.useCallback(() => {
    toneMetadataRequest.current?.abort();
    toneMetadataRequest.current = null;
    setViewerToneLoading(false);
    setViewerToneVisible(false);
    setToneSource(null);
  }, []);
  const dismissToneEditor = () => {
    restoreToneButtonFocus.current = true;
    closeToneEditor();
  };
  React.useLayoutEffect(() => {
    if (viewerToneVisible || viewerToneLoading || !restoreToneButtonFocus.current) return;
    restoreToneButtonFocus.current = false;
    if (viewerVisible) viewerToneButtonRef.current?.focus({ preventScroll: true });
  }, [viewerToneVisible, viewerToneLoading, viewerVisible]);

  React.useEffect(() => {
    closeToneEditor();
    toneSourceCache.current = null;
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
    return () => toneMetadataRequest.current?.abort();
  }, [currentViewerPhotoId, viewerVisible, closeToneEditor]);

  React.useLayoutEffect(() => {
    if (!accessLost) return;
    closeToneEditor();
    toneSourceCache.current = null;
    clearRenderedTonePhoto();
  }, [accessLost, closeToneEditor]);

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
    if (!photoId || isGalleryDenied()) return;
    const normalized = normalizePhotoAdjustments(adjustments);
    const versioned = (url) => url ? `${url}${url.includes('?') ? '&' : '?'}edit=${encodeURIComponent(data.editRevision || '')}` : url;
    data = { ...data, url: versioned(data.url), thumbUrl: versioned(data.thumbUrl) };
    rememberPhotoMetadata([{ ...data, id: photoId }]);
    setPhotoAdjustmentsMap((prev) => ({ ...(prev || {}), [photoId]: normalized }));
    reconcileGalleryRows([photoId], meta => ({ ...meta, ...data, adjustments: normalized,
      thumbSrc: data.thumbUrl || meta.thumbSrc, originalSrc: data.url || meta.originalSrc }));
    clearDirectMediaUrlCache();
  }, [isGalleryDenied, reconcileGalleryRows, rememberPhotoMetadata]);

  const activeTonePhotoRef = React.useRef(currentViewerPhotoId);
  activeTonePhotoRef.current = currentViewerPhotoId;
  const toneDirty = Boolean(viewerToneBaseRevision) &&
  !(isDefaultPhotoAdjustments(viewerToneDraft) && isDefaultPhotoAdjustments(currentViewerAdjustment)) &&
  getToneAdjustmentKey(viewerToneDraft) !== getToneAdjustmentKey(currentViewerAdjustment);

  const openToneEditor = React.useCallback(async () => {
    if (viewerToneSaving || isGalleryDenied() || !canEditItem(photoMetas?.[viewerIndex])) return;
    if (!currentViewerPhotoId) return Toast.warning('无法获取照片 ID');
    if (viewerToneVisible || viewerToneLoading) { closeToneEditor(); return; }
    const photoId = currentViewerPhotoId;
    const token = getToken();
    const controller = new AbortController();
    const { signal } = controller;
    toneMetadataRequest.current = controller;
    setViewerToneLoading(true);
    const current = () => !signal.aborted && toneMetadataRequest.current === controller && viewerState.current?.visible &&
      getToken() === token && !isGalleryDenied() && activeTonePhotoRef.current === photoId;
    const readSource = () => {
      const promise = requestWorkingToneSource(photoId, { signal });
      // The source may reject before the metadata request finishes.
      void promise.catch(() => {});
      return promise;
    };
    const cached = toneSourceCache.current;
    const reusable = cached?.photoId === photoId && cached.token === token ? cached : null;
    try {
      const metadata = albumReads.photo(photoId, { signal });
      const prefetched = reusable ? null : readSource();
      const data = await metadata;
      if (!current()) { controller.abort(); return; }
      if (!data.editRevision) throw new Error('服务器尚未支持原画质编辑保存');
      const saved = normalizePhotoAdjustments(data.adjustments);
      patchPhotoAdjustmentState(photoId, saved, data);
      const source = reusable?.revision === data.editRevision ? Promise.resolve(reusable.source) : prefetched || readSource();
      void source.then(result => {
        if (current() && result.blob.size <= TONE_SOURCE_CACHE_BYTES) {
          toneSourceCache.current = { photoId, token, revision: data.editRevision, source: result };
        }
      }, () => { if (current()) toneSourceCache.current = null; });
      setToneSource({ photoId, promise: source });
      if (!toneDirty) {
        setViewerToneDraft(saved);
        setViewerToneBaseRevision(data.editRevision);
        setViewerToneComparison('adjusted');
        setViewerToneMode('tone');
        setViewerToneSourceSize(null);
        setViewerToneHistory({ past: [], future: [] });
        setViewerToneHoldingOriginal(false);
      }
      setViewerToneAnalyzing(true);
      setViewerToneError('');
      setViewerToneVisible(true);
    } catch (error) {
      if (current()) {
        if ([401, 403, 404].includes(error.status)) clearRenderedTonePhoto(photoId);
        toneSourceCache.current = null;
        Toast.error(error.message || '无法读取编辑信息');
      }
      controller.abort();
    } finally {
      if (toneMetadataRequest.current === controller) setViewerToneLoading(false);
    }
  }, [currentViewerPhotoId, canEditItem, photoMetas, viewerIndex, viewerToneVisible, viewerToneSaving,
    viewerToneLoading, toneDirty, closeToneEditor, isGalleryDenied, patchPhotoAdjustmentState, albumReads]);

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
    setViewerToneDraft(next);
  }, [recordToneHistory, viewerToneDraft]);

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
      toneSourceCache.current = null;
      clearRenderedTonePhoto(currentViewerPhotoId);
      patchPhotoAdjustmentState(currentViewerPhotoId, saved, data);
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

  const resetFaceSplitState = React.useCallback(() => {
    faceSplitRequestRef.current?.abort();
    faceSplitRequestRef.current = null;
    faceSplitResumeRef.current = null;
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
    setFaceSplitSubmitting(null);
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

  React.useLayoutEffect(() => { closeFacePersonModalRef.current = closeFacePersonModal; }, [closeFacePersonModal]);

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
        reviewCandidates: canEditFacePersonName,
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
  }, [pickFacePersonHeroPhoto, projectId, photoMetas, loadFacePersonAvatar, canEditFacePersonName]);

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
  const readSplitPage = React.useCallback(async (page, controller, resume) => {
    const loading = page === 1 ? setFaceSplitLoading : setFaceSplitLoadingMore;
    loading(true);
    setFaceSplitError('');
    try {
      let data;
      let nextPage = page;
      const refreshed = new Map();
      do {
        data = await getPersonFaces({ personId: facePersonData.personId, page: nextPage, pageSize: 48, signal: controller.signal });
        if (controller.signal.aborted) return;
        for (const face of Array.isArray(data?.faces) ? data.faces : []) refreshed.set(String(face.faceId), face);
        nextPage++;
      // 拆出后分页偏移会变化，重新读取已展开的页，必要时多读到下一张。
      } while (data?.hasMore && resume && (nextPage <= resume.throughPage || refreshed.size <= resume.index));
      const rows = Array.from(refreshed.values());
      if (resume) {
        faceSplitResumeRef.current = null;
        const next = refreshed.get(String(resume.faceId)) || rows[Math.min(resume.index, rows.length - 1)];
        if (next) focusAfterSplitRead(() => faceSplitGridRef.current?.querySelector(`[data-split-face="${CSS.escape(String(next.faceId))}"]`));
      }
      setFaceSplitFaces(previous => {
        if (page === 1) return rows;
        const seen = new Set(previous.map(face => String(face.faceId)));
        return previous.concat(rows.filter(face => !seen.has(String(face.faceId))));
      });
      setFaceSplitTotal(Number(data?.total) || rows.length);
      setFaceSplitHasMore(Boolean(data?.hasMore));
      setFaceSplitNextPage(nextPage);
    } catch (err) {
      if (!controller.signal.aborted) {
        if (resume) focusAfterSplitRead(() => faceSplitGridRef.current?.querySelector('button'));
        setFaceSplitError(err?.userMessage || '人脸读取失败，请重试');
      }
    } finally {
      if (!controller.signal.aborted) loading(false);
    }
  }, [facePersonData?.personId, focusAfterSplitRead]);

  const startFaceSplit = React.useCallback((resume) => {
    if (!facePersonData?.personId) return;
    resetFaceSplitState();
    const controller = new AbortController();
    faceSplitRequestRef.current = controller;
    faceSplitResumeRef.current = resume;
    setFaceSplitMode('select');
    void readSplitPage(1, controller, resume);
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

  const confirmFaceSplit = React.useCallback(async (continueReview = false) => {
    if (faceSplitSubmittingRef.current || !facePersonData?.personId || !splitSelection?.moveList.length) return;
    if (splitSelection.moveList.length >= splitSelection.visibleTotal) {
      setFaceSplitError('至少保留一张脸给原人物');
      return;
    }
    if (!faceSplitConfirming) {
      setFaceSplitError('');
      setFaceSplitConfirming(true);
      return;
    }

    const profileRequest = facePersonRequestRef.current;
    const splitRequest = faceSplitRequestRef.current;
    faceSplitSubmittingRef.current = true;
    setFaceSplitSubmitting(continueReview ? 'continue' : 'save');
    setFaceSplitError('');
    try {
      const res = await splitPerson({
        personId: facePersonData.personId,
        ...splitSelection.assignments,
        newPersonName: String(faceSplitNewName || '').trim()
      });
      Toast.success(`已拆出 ${res?.movedFaces ?? splitSelection.moveList.length} 张脸到新人物 #${res?.newPersonId || ''}`);

      // 受影响照片的人脸缓存作废，查看器里的人脸框标签会重新拉取
      const movedPhotoIds = new Set(splitSelection.moveList.map(face => String(face.photoId || '')).filter(Boolean));
      invalidateViewerFaces(movedPhotoIds);
      if (profileRequest && facePersonRequestRef.current === profileRequest) {
        void openFacePersonModal({ personId: facePersonData.personId, personName: facePersonData.personName }, res?.original);
        if (continueReview) {
          const moved = new Set(splitSelection.assignments.moveFaceIds);
          const lastSeed = Array.from(faceSplitSeedIds).at(-1);
          const anchor = faceSplitFaces.findIndex(face => String(face.faceId) === lastSeed) + 1;
          const next = faceSplitFaces.slice(anchor).find(face => !moved.has(String(face.faceId)));
          const index = faceSplitFaces.slice(0, anchor).filter(face => !moved.has(String(face.faceId))).length;
          startFaceSplit({ faceId: next?.faceId, index, throughPage: faceSplitNextPage - 1 });
          return;
        }
      }
      if (faceSplitRequestRef.current === splitRequest) resetFaceSplitState();
    } catch (err) {
      console.error('splitPerson failed', err);
      setFaceSplitError(err?.userMessage || err?.message || '拆分失败，请重试');
      focusAfterSplitRead(() => faceSplitPreviewActionsRef.current?.querySelector('.face-review-confirm-opener'));
    } finally {
      faceSplitSubmittingRef.current = false;
      setFaceSplitSubmitting(null);
      setFaceSplitConfirming(false);
    }
  }, [facePersonData, splitSelection, faceSplitNewName, faceSplitConfirming, faceSplitSeedIds, faceSplitFaces,
    faceSplitNextPage, resetFaceSplitState, startFaceSplit, invalidateViewerFaces, openFacePersonModal, focusAfterSplitRead]);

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

  const faceLabelChoices = canEditFacePersonName && !facePersonLoading && !facePersonData?.readFailed
    && (facePersonNameConflict?.candidates || facePersonData?.reviewCandidates);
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

  const saveFacePersonName = React.useCallback(async (selectedPersonId, reviewCandidate = false) => {
    if (!facePersonData || facePersonData.readFailed) return;
    const controller = facePersonRequestRef.current;
    const nextName = String(facePersonEditName || '').trim();
    if (!nextName && !selectedPersonId) {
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
          faceId: facePersonData.faceId, reviewCandidate,
          ...(selectedPersonId ? {personId: selectedPersonId} : {personName: nextName})
        });
      }
      if (facePersonRequestRef.current !== controller) return;

      const normalized = normalizeFacePerson(data, {
        faceId: facePersonData.faceId || '',
        personId: facePersonData.personId || '',
        personName: nextName
      });
      const name = normalized.personName || (selectedPersonId ? '' : nextName);
      setFacePersonData(previous => {
        if (previous?.personId && previous.personId === normalized.personId) return { ...previous, personName: name, displayName: name };
        return { ...normalized, personName: name, displayName: name || normalized.displayName };
      });
      setFacePersonEditName(name);
      setFacePersonNameConflict(null);
      updateViewerFaceName(normalized.personId, normalized.faceId, name);

      Toast.success(selectedPersonId ? '已确认人物归属' : '人物姓名已更新');
      if (data?.profilePending) void openFacePersonModal({
        faceId: normalized.faceId, personId: normalized.personId, personName: name,
      });
    } catch (err) {
      if (facePersonRequestRef.current !== controller) return;
      console.error('saveFacePersonName failed', err);
      const parsed = readErrorBody(err);
      if (parsed?.error === 'FACE_REVIEW_CHANGED') {
        Toast.warning('人物归属或候选档案已变更，正在重新读取');
        setFacePersonSaving(false);
        await openFacePersonModal(facePersonData.sourceFace);
        return;
      }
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

    if (requestFacePreview) return null; // Empty metadata cannot provide a local preview.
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
    if (!viewerToneVisible || toneSource?.photoId !== currentViewerPhotoId || Array.isArray(viewerFaceMap[currentViewerPhotoId])) {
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
  }, [viewerToneVisible, toneSource, currentViewerPhotoId, viewerFaceMap, ensureViewerFacesCached]);

  const handleDetectViewerFaces = React.useCallback(async () => {
    const meta = photoMetas?.[viewerIndex] || null;
    const photoId = getPhotoRecordId(meta);
    if (!photoId) {
      Toast.warning('当前照片缺少ID，无法显示人脸框');
      return;
    }

    if (viewerFaceOverlayVisible) {
      setViewerFaceOverlayVisible(false);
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
      Toast.info('暂无可显示的人脸框');
      return;
    }
    setViewerFaceOverlayVisible(true);
  }, [photoMetas, viewerIndex, viewerFaceOverlayVisible, ensureViewerFacesCached]);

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
  const activeViewerSeq = viewerSeq?.indexes || (recommendationReview ? recommendationIndexes : onlyOwnUploads ? mediaFilteredIndexes : null);
  const sequenceLength = activeViewerSeq ? activeViewerSeq.length : viewerCount;
  const sequencePosition = activeViewerSeq ? activeViewerSeq.indexOf(viewerIndex) : viewerIndex;
  const neighborIndex = direction => {
    if (sequencePosition < 0 || sequenceLength <= 1) return viewerIndex;
    const position = (sequencePosition + direction + sequenceLength) % sequenceLength;
    return activeViewerSeq ? activeViewerSeq[position] : position;
  };
  const prevViewerIndex = neighborIndex(-1);
  const nextViewerIndex = neighborIndex(1);
  const viewerMediaSrc = viewerAccessDenied ? '' : viewerDirectMedia.src;
  const viewerToneActive = viewerToneVisible && toneSource?.photoId === currentViewerPhotoId;
  const viewerAdjustments = viewerToneActive ? viewerToneDraft : currentViewerAdjustment;

  const viewerNeighborSrc = index => {
    if (!viewerVisible || viewerAccessDenied || index === viewerIndex || isVideoMeta(photoMetas[index])) return '';
    const neighborId = getPhotoRecordId(photoMetas[index]);
    if (!readOnly && peekViewerDirectMediaLease(neighborId, 'thumb', viewerMediaScope)) return '';
    const src = getViewerTargetSrc(index, false);
    return src === viewerMediaSrc ? '' : src;
  };
  useGalleryPreviewWarmup(viewerNeighborSrc(prevViewerIndex), viewerNeighborSrc(nextViewerIndex));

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

  const openViewerAt = React.useCallback((index, openerId = null) => {
    if (!canBrowse || index < 0 || !photoMetas[index]) return false;
    const photoId = getPhotoRecordId(photoMetas[index]);
    if (photoId && !openMediaRoute(photoId)) return false;
    // History Forward reopens the viewer through its URL while the gallery tile has focus.
    const focusedCard = document.activeElement?.closest('.detail-photo-item[data-photo-id]');
    setViewerOpenerId(openerId ?? (galleryRef.current?.contains(focusedCard) ? focusedCard.dataset.photoId : null));
    setViewerEnableOpenZoom(true);
    setViewerIndex(index);
    setViewerShowOriginal(false);
    setViewerVisible(true);
    setViewerSeq(null); // 找我和文章配图在调用后指定翻页范围
    return true;
  }, [canBrowse, photoMetas]);

  // 拍照找我：命中照片 → 打开查看器,且翻页限定在命中集合内(按相似度顺序)
  const [findMeOpen, setFindMeOpen] = React.useState(false);
  const [findMePreview, setFindMePreview] = React.useState(null);
  const handleFindMePick = React.useCallback((m, allMatches) => {
    const target = findMePreviewTarget(photoMetas, m, allMatches);
    if (target.matches) {
      setFindMeOpen(false);
      setFindMePreview({ projectId, ...target });
      return;
    }
    if (target.index == null) { Toast.info('这张照片没有可用的预览地址'); return; }
    setFindMeOpen(false);
    if (openViewerAt(target.index)) setViewerSeq({ label: '找我结果', indexes: target.indexes });
  }, [photoMetas, openViewerAt, projectId]);

  const lastAutoOpenedPhotoKeyRef = React.useRef('');
  const missingAutoOpenKey = React.useRef('');
  React.useEffect(() => {
    // Navigation publishes the target URL before the parent replaces the album component.
    if (routeProjectId !== String(projectId)) return;
    if (!routePhotoId && !initialOpenPhotoSrc) {
      missingAutoOpenKey.current = '';
      if (lastAutoOpenedPhotoKeyRef.current) {
        lastAutoOpenedPhotoKeyRef.current = '';
        setViewerVisible(false);setViewerToneVisible(false);
        setViewerEnableOpenZoom(false);setViewerShowOriginal(false);
      }
      return;
    }
    if (!canBrowse) return;
    const key = `${String(projectId || '')}:${routePhotoId || initialOpenPhotoSrc}`;
    if (lastAutoOpenedPhotoKeyRef.current === key) return;
    const idx = findProjectPreviewIndex(photoMetas, { photoId: routePhotoId, src: initialOpenPhotoSrc }, resolveAssetUrl);
    if (idx < 0) {
      if (gallerySettled && !searching && missingAutoOpenKey.current !== key) {
        missingAutoOpenKey.current = key;
        Toast.warning('这张照片不在当前可见相册中');
        if (routePhotoId) closeMediaRoute();
      }
      return;
    }
    if (!viewerVisible || viewerIndex !== idx) {
      if (!openViewerAt(idx)) return;
      // Back from a publication restores the filtered sequence as well as the
      // image. A refreshed gallery may have reordered or removed its photos.
      const origin = publicationOrigin.current;
      if (origin?.key === route.entry.key && origin.projectId === projectId) {
        const positions = new Map(photoMetas.map((photo, i) => [getPhotoRecordId(photo), i]));
        const indexes = origin.photoIds.map(id => positions.get(id)).filter(i => i !== undefined);
        if (indexes.includes(idx)) setViewerSeq({ label: origin.label, indexes });
      }
    }
    const targetPhotoId = getPhotoRecordId(photoMetas[idx]);
    missingAutoOpenKey.current = '';
    lastAutoOpenedPhotoKeyRef.current = key;
    if (typeof onInitialOpenPhotoHandled === 'function') {
      onInitialOpenPhotoHandled(targetPhotoId);
    }
  }, [route.entry.key, routeProjectId, routePhotoId, initialOpenPhotoSrc, canBrowse, gallerySettled, searching, photoMetas, projectId, openViewerAt, onInitialOpenPhotoHandled, viewerVisible, viewerIndex]);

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
  const viewerOpenerIndex = React.useMemo(() => viewerOpenerId ? galleryIndexes.find(index =>
    String(getPhotoRecordId(photoMetas[index]) || '') === viewerOpenerId) : undefined,
  [viewerOpenerId, galleryIndexes, photoMetas]);
  const wasViewerOpen = React.useRef(false);
  React.useLayoutEffect(() => {
    const closed = wasViewerOpen.current && !viewerVisible;
    wasViewerOpen.current = viewerVisible;
    if (closed && viewerOpenerId && routeProjectId === String(projectId) && canBrowse) {
      // Keep the opener mounted through dialog cleanup, even if its row left the window.
      const card = galleryRef.current?.querySelector(`[data-photo-id="${CSS.escape(viewerOpenerId)}"]`);
      const opener = card?.querySelector('.detail-photo-open, .detail-video-thumb');
      if (opener && document.activeElement === document.body) opener.focus({ preventScroll: true });
      if (opener && document.activeElement === opener) opener.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [viewerVisible, viewerOpenerId, routeProjectId, projectId, canBrowse]);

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
    if (!initialOpenUpload) { uploadLinkHandled.current = false; return; }
    if (uploadLinkHandled.current || !gallerySettled) return;
    uploadLinkHandled.current = true;
    if (!error && project && canUploadPhotos) openUploadPicker();else
    if (!error) Toast.warning('当前账号没有该相册的上传权限');
    onInitialUploadHandled?.();
  }, [initialOpenUpload, gallerySettled, error, project, canUploadPhotos, onInitialUploadHandled, openUploadPicker]);

  React.useEffect(() => {
    if (!canUploadPhotos) return;
    warmUploadApiProbe();
  }, [canUploadPhotos]);

  // ========== Photo Editing Handlers ==========
  const applyPhotoMetadata = React.useCallback((photoId, data) => {
    if (isGalleryDenied()) return;
    const tags = readPhotoTags(data.tags);
    const description = data.description ?? '';
    applyViewerMetadata(photoId, { ...data, tags, description });
    rememberPhotoMetadata([{ ...data, id: photoId }]);
    reconcileGalleryRows([photoId], item => ({ ...item, tags, description,
      descriptionSource: data.descriptionSource, tagsSource: data.tagsSource }));
    editedSearch.current = albumSearchOptions;
  }, [rememberPhotoMetadata, albumSearchOptions, isGalleryDenied, reconcileGalleryRows, applyViewerMetadata]);
  const photoEditor = usePhotoMetadataEditor({ visible: viewerVisible, photoId: currentViewerPhotoId,
    photo: currentViewerMeta, canEdit: albumReady && canEditItem(currentViewerMeta), onMetadata: applyPhotoMetadata });
  const { dirty: viewerEditDirty, saving: viewerEditSaving, recommended: viewerRecommended } = photoEditor;
  React.useEffect(() => {
    if (!viewerVisible || !(viewerEditDirty || toneDirty || viewerToneSaving || viewerEditSaving)) return undefined;
    const unblock = getNavigation().block((next) => {
      const current = new URL(window.location.origin + route.url),target = new URL(next, window.location.origin);
      if (current.pathname === target.pathname && ['projectId', 'photoId'].every((key) => current.searchParams.get(key) === target.searchParams.get(key))) return true;
      if (viewerToneSaving || viewerEditSaving) {Toast.info('正在保存，请稍候再离开');return false;}
      return window.confirm('有尚未保存的照片修改，离开将丢弃这些修改。是否继续？');
    });
    const beforeUnload = (event) => {event.preventDefault();event.returnValue = '';};
    window.addEventListener('beforeunload', beforeUnload);
    return () => {unblock();window.removeEventListener('beforeunload', beforeUnload);};
  }, [viewerVisible, viewerEditDirty, toneDirty, viewerToneSaving, viewerEditSaving, route.url]);


  // Revalidate membership on reopen; the server reuses grouping by data revision.
  const loadSimGroups = React.useCallback(async () => {
    if (!projectId || isGalleryDenied()) return { groups: [], photos: {} };
    if (simRequestRef.current) return simRequestRef.current.promise;
    const controller = new AbortController();
    const token = getToken(), binding = tabWorkspaceHeaders(token);
    const headers = readOnly ? undefined : workspaceHeaders(galleryUnitId);
    const checkScope = () => {
      assertCurrentSession(token);
      if (isGalleryDenied() || binding !== tabWorkspaceHeaders(token) ||
          (!readOnly && binding && binding['x-mamage-unit-id'] !== headers['x-mamage-unit-id'])) {
        throw new DOMException('相册所属工作空间已切换', 'AbortError');
      }
    };
    const active = { controller, promise: null };
    simRequestRef.current = active;
    const timeout = setTimeout(() => {active.timedOut = true;controller.abort();}, 90000);
    setSimLoading(true);
    setSimError(null);setSimGroups(null);setSimPhotos({});
    active.promise = (async () => {
      try {
        const result = await readSimilarityPhotos(projectId, importCursorRows, request,
          { readOnly, headers, signal: controller.signal, checkScope });
        if (controller.signal.aborted) return { groups: [], photos: {} };
        checkScope();
        setSimGroups(result.groups);setSimPhotos(result.photos);
        return result;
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
  }, [projectId, readOnly, galleryUnitId, importCursorRows, isGalleryDenied]);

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
      reconcileGalleryRows(removed, () => null);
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
  }, [reconcileGalleryRows, canDeleteItem, simPhotos]);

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
      const p = await albumReads.photo(photoId);
      if (!p || !p.id) return;
      const thumbSrc = resolveAssetUrl(getPhotoThumbCandidate(p)) || resolveAssetUrl(p.thumbUrl || p.url);
      const originalSrc = resolveAssetUrl(getPhotoOriginalCandidate(p)) || resolveAssetUrl(p.url);
      if (!thumbSrc) return;
      editGalleryRows(current => current.some(meta => getPhotoRecordId(meta) === getPhotoRecordId(p))
        ? current : [...current, { ...p, thumbSrc, originalSrc }]);
    } catch (e) {
      console.warn('append rescued photo failed', e);
    }
  }, [albumReads, editGalleryRows]);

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

  const buildTransferItem = React.useCallback(index => {
    const meta = photoMetas[index];
    if (!isAlbumReady() || !meta || meta.uploadPlaceholder) return null;
    const id = getPhotoRecordId(meta);
    const url = meta.originalSrc || meta.url || meta.thumbSrc || images[index];
    if (!url) return null;
    const { description, tags } = getPhotoSemanticState(meta);
    return {
      id: id || url, url, thumbSrc: meta.thumbSrc || images[index] || url,
      originalFilename: getOriginalFilename(meta), title: meta.title || '',
      description, tags, mediaType: getMediaTypeFromItem(meta),
      projectId: meta.projectId || meta.project_id || projectId || resolvedProject?.id || null,
      projectTitle: title, eventDate: meta.eventDate || resolvedProject?.eventDate || null,
      photographerId: meta.photographerId || meta.photographer_id || null,
      photographerName: meta.photographerName || meta.photographer_name || '',
      faceNames: extractFaceNames(meta, viewerFaceMap[id]),
    };
  }, [isAlbumReady, photoMetas, images, getPhotoSemanticState, projectId, resolvedProject, title, viewerFaceMap]);

  const selectedTransferItems = React.useCallback(() => selectedIndexes.map(buildTransferItem).filter(Boolean),
    [selectedIndexes, buildTransferItem]);
  const reviewTransferItems = React.useCallback(() => reviewSelection.selectedIndexes.map(buildTransferItem).filter(Boolean),
    [reviewSelection.selectedIndexes, buildTransferItem]);
  React.useEffect(() => {
    if (!stationSelectionRef) return;
    stationSelectionRef.current = !albumReady ? null : recommendationReview
      ? canSelectRecommendations ? reviewTransferItems : null
      : selectedTransferItems;
    return () => { stationSelectionRef.current = null; };
  }, [stationSelectionRef, albumReady, selectedTransferItems, recommendationReview, canSelectRecommendations, reviewTransferItems]);

  const getDragSelectionIndexes = React.useCallback(index =>
    selectedMap[index] ? selectedIndexes : [index], [selectedMap, selectedIndexes]);

  const handlePhotoDragStart = React.useCallback((e, index) => {
    if (!isAlbumReady()) { e.preventDefault(); return; }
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
  }, [buildTransferItem, getDragSelectionIndexes, isAlbumReady]);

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
  const viewerPhotographer = freshViewerPhoto && Object.hasOwn(freshViewerPhoto, 'photographerName')
    ? freshViewerPhoto.photographerName || (freshViewerPhoto.photographerId ? `摄影师 #${freshViewerPhoto.photographerId}` : '')
    : photographerCredit(currentViewerMeta);
  const viewerCredit = [viewerPhotographer, getPhotoTimelineSectionLabel(currentViewerMeta, uploadTimelineSections)]
    .filter(Boolean).join(' · ');
  const galleryCaptionId = React.useId();
  const renderPhotoItem = React.useCallback((src, overallIndex) => {
    const readyKey = `${overallIndex}|${src}`;
    const isReady = Object.hasOwn(loadedRatios, readyKey);
    const ratio = ratioFor(src, overallIndex);
    const meta = photoMetas?.[overallIndex] || {};
    const isVideo = isVideoMeta(meta);
    const videoUploadState = isVideo ? getVideoUploadState(meta) : '';
    const videoUnavailable = videoUploadState === 'processing' || videoUploadState === 'failed';
    const known = photoInfo.get(getPhotoRecordId(meta));
    const captionId = `${galleryCaptionId}-${overallIndex}`;
    const mediaName = meta.title || meta.originalFilename || `第 ${overallIndex + 1} ${isVideo ? '个' : '张'}`;
    const mediaSrc = isVideo ? meta.thumbSrc || meta.thumbUrl || src || meta.originalSrc || meta.url : src;
    const videoPosterSrc = isVideo && isImageUrl(mediaSrc) ? mediaSrc : '';
    const tagPreview = !isVideo && !selectingGallery ? getPhotoSemanticState(meta) : null;
    const tagDescriptionId = captionId + '-tags';
    const kind = isVideo ? '视频' : '照片';
    const action = selectingGallery ? `选择${kind}` : videoUploadState === 'failed' ? '视频处理失败'
      : videoUploadState === 'processing' ? '视频转码中' : `打开${kind}`;
    const tileProps = {
      type: 'button',
      'aria-label': `${action} ${mediaName}`,
      'aria-pressed': selectingGallery ? Boolean(selectedMap[overallIndex]) : undefined,
      'aria-describedby': tagPreview ? `${captionId} ${tagDescriptionId}` : captionId,
      onClick: () => {
        if (selectingGallery) return toggleSelect(overallIndex);
        if (videoUploadState === 'processing') return Toast.info('视频已上传，正在转码，完成后可观看');
        if (videoUploadState === 'failed') return Toast.warning('视频处理失败，请重新上传');
        if (focusPhotoId) {
          consumePhotoFocusIntent(projectId, focusPhotoId);
          setFocusPhotoId(null);
        }
        openViewerAt(overallIndex, String(getPhotoRecordId(meta) || ''));
      },
    };
    const selectionMark = selectingGallery && <span className="detail-photo-select" aria-hidden="true">
      <span className={`mamage-photo-checkmark${selectedMap[overallIndex] ? ' is-on' : ''}`} />
    </span>;
    const photographerLabel = photographerCredit(meta) || '未知摄影师';
    const timelineLabel = !useTimelineGallery && getPhotoTimelineSectionLabel(meta, uploadTimelineSections);
    const adjustments = getAdjustmentForPhoto(meta);
    const adjustmentStyle = getPhotoAdjustmentStyle(adjustments);
    const useExactThumbnailTone = !isDefaultPhotoAdjustments(adjustments);
    return (
      <div className={`detail-photo-item${searchKeywordTrimmed ? ' search-result-enter' : ''}${searchStationFooter ? ' has-station-footer' : ''}${String(getPhotoRecordId(meta) || '') === highlightedPhotoId ? ' is-photo-focused' : ''}`} key={meta.id || overallIndex}
      data-photo-id={getPhotoRecordId(meta) || undefined} tabIndex={-1}
      style={{ aspectRatio: !searchStationFooter && (galleryMode === 'grid' || searchKeywordTrimmed) ? '1 / 1' : undefined,
        '--search-order': overallIndex % 8, '--search-station-footer': searchStationFooter ? `${SEARCH_STATION_FOOTER_HEIGHT}px` : undefined }}>
      <div className="detail-photo">
        <PhotoTagPreview analysis={tagPreview} descriptionId={tagDescriptionId}>
          {isVideo ?
            <button {...tileProps}
              className={`detail-video-thumb${videoUnavailable ? ' is-unavailable' : ''}${videoUploadState === 'failed' ? ' is-failed' : ''}`}
              draggable={albumReady && !videoUnavailable}
              onDragStart={(e) => handlePhotoDragStart(e, overallIndex)}
              onDragEnd={handlePhotoDragEnd}
              style={{ cursor: selectingGallery ? 'pointer' : videoUnavailable ? 'not-allowed' : 'zoom-in', aspectRatio: galleryMode === 'masonry' ? `${ratio}` : undefined }}
              aria-disabled={!selectingGallery && videoUnavailable || undefined}>
              {videoPosterSrc ?
              <img
                src={videoPosterSrc}
                draggable={false}
                className={`detail-photo-img detail-video-thumb-media${isReady ? ' is-ready' : ''}`}
                alt={`${title}-${overallIndex}`}
                data-gallery-thumbnail=""
                loading="lazy"
                decoding="async"
                onLoad={event => handleGalleryImageLoad(overallIndex, src, event)} /> :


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
              {selectionMark}
            </button> :

            <button {...tileProps} className="detail-photo-open" draggable={albumReady && !recommendationReview && !meta.uploadPlaceholder}
              onDragStart={(e) => handlePhotoDragStart(e, overallIndex)} onDragEnd={handlePhotoDragEnd}>
            <ViewerToneImage
              src={src}
              photoId={getPhotoRecordId(meta)}
              adjustments={adjustments}
              exact={useExactThumbnailTone}
              revision={meta.editRevision}
              maxSize={720}
              pixelVariant="thumb"
              hiddenImageInteractive
              alt=""
              data-gallery-thumbnail=""
              loading="lazy"
              decoding="async"
              className={`detail-photo-img${isReady ? ' is-ready' : ''}`}
              draggable={false}
              onLoad={event => handleGalleryImageLoad(overallIndex, src, event)}
              style={{ display: 'block', cursor: selectingGallery ? 'pointer' : 'zoom-in', aspectRatio: galleryMode === 'masonry' ? `${ratio}` : undefined, ...(adjustmentStyle || {}) }}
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
              />
              {selectionMark}
            </button>

            }
          <div id={captionId} className={searchKeywordTrimmed && meta.matchEvidence ? 'detail-photo-chip-row has-search-evidence' : 'detail-photo-chip-row'}>
            {searchKeywordTrimmed && meta.matchEvidence
              ? <SearchMatchEvidence className="detail-photo-chip" evidence={meta.matchEvidence} />
              : <div className="detail-photo-chip" title={photographerLabel}>{photographerLabel}</div>}
            {timelineLabel && <div className="detail-photo-chip detail-photo-chip--section" title={timelineLabel}>{timelineLabel}</div>}
          </div>
          <PhotoSelectionBadges photo={known ?? meta} aiLabel={!isVideo && showGalleryAiLabels && known?.aiLabel}
            recommended={(known?.visibleTags ?? readPhotoTags(meta.tags)).includes('推荐')} />
        </PhotoTagPreview>
        {canSelectRecommendations && <button type="button" className="detail-photo-select album-recommendation-mark"
          aria-label={`选择候选照片 ${mediaName}`} aria-pressed={Boolean(reviewSelectedMap[overallIndex])}
          onClick={() => toggleReviewSelection([overallIndex])}>
          <span className={`mamage-photo-checkmark${reviewSelectedMap[overallIndex] ? ' is-on' : ''}`} aria-hidden="true" />
        </button>}
      </div>
      {searchStationFooter && !selectingGallery && !videoUnavailable && !meta.uploadPlaceholder && hasTransferableThumbnail(meta) &&
        <PhotoStationButton photo={meta} projectId={projectId} projectTitle={title} workspaceId={galleryUnitId}
          label={mediaName} showText />}
    </div>);

  }, [albumReady, galleryCaptionId, title, handlePhotoDragStart, handlePhotoDragEnd, handleGalleryImageLoad, selectingGallery, photoMetas, images, photoInfo, showGalleryAiLabels, selectedMap, toggleSelect, photographerCredit, openViewerAt, projectId, focusPhotoId, loadedRatios, ratioFor, galleryMode, searchKeywordTrimmed, highlightedPhotoId, getPhotoSemanticState, getAdjustmentForPhoto, uploadTimelineSections, useTimelineGallery, recommendationReview, canSelectRecommendations, reviewSelectedMap, toggleReviewSelection, searchStationFooter, galleryUnitId]);

  const canManageAlbumActions = canUpdateProject && canAll('projects.update');
  const albumUnitId = resolvedProject?.unitId ?? resolvedProject?.unit_id;
  const inCurrentUnit = albumUnitId == null || Number(albumUnitId) === Number(shareUnitId);
  const activityProjectId = albumReady && !readOnly && resolvedProject && inCurrentUnit &&
    Array.isArray(currentUser?.permissions) && currentUser.permissions.includes('ai.generate')
    ? parseRecordId(projectId) : null;
  const canReadPersonActivities = activityProjectId && currentUser.permissions.includes('photos.view')
    && currentUser.permissions.includes('faces.view') && currentUser.facePermissions?.search !== false;
  const closeAndRunAlbumAction = action => () => {
    setActionSheetOpen(false);
    action();
  };
  const albumActions = [
    albumReady && onShareAlbum && shareUnitId && Number(resolvedProject?.unitId) === Number(shareUnitId) && {
      key: 'share', label: '分享相册', ariaLabel: '分享当前相册', icon: <IconShare />, note: '部门或公开链接',
      onClick: closeAndRunAlbumAction(() => onShareAlbum({ id: Number(projectId), title, unitId: Number(shareUnitId) })),
    },
    canUploadPhotos && {
      key: 'import', label: '链接转存', ariaLabel: '从外部链接转存照片', icon: <IconDownload />, note: '从外部相册导入',
      onClick: closeAndRunAlbumAction(() => setExternalImportVisible(true)),
    },
    { key: 'layout', label: galleryMode === 'grid' ? '瀑布流' : '网格', ariaLabel: '切换照片布局',
      icon: galleryMode === 'grid' ? <IconMasonryView /> : <IconGridView />, note: '切换排列',
      onClick: closeAndRunAlbumAction(() => handleGalleryModeChange(galleryMode === 'grid' ? 'masonry' : 'grid')) },
    albumReady && { key: 'recommendations', label: 'AI 推荐照片', ariaLabel: '查看 AI 推荐照片', icon: <IconSparkleAI />,
      note: reviewLoading ? '正在加载' : `当前范围 ${recommendationIndexes.length} 张`, onClick: startRecommendationReview },
    albumReady && { key: 'similar', label: '相似照片', ariaLabel: '查看相似照片', icon: <IconSimilarStack />, note: '成组查看',
      onClick: closeAndRunAlbumAction(openSimilarityModal) },
    albumReady && { key: 'find-me', label: '拍照找我', icon: <IconFaceScan />, note: '自拍一张，找出有你的照片',
      onClick: closeAndRunAlbumAction(() => setFindMeOpen(true)) },
    { key: 'search', label: '搜索', ariaLabel: '搜索照片', icon: <IconSearch />, pressed: detailSearchVisible,
      note: searchKeywordTrimmed ? `${images.length} 张结果` : '照片/标签/人',
      onClick: closeAndRunAlbumAction(() => onFocusHeaderSearch ? onFocusHeaderSearch() : setSearchOpen(true)) },
    activityProjectId && {
      key: 'activity-assets', label: '活动资料', icon: <Newspaper />, note: '关联场次与报道',
      onClick: closeAndRunAlbumAction(() => setActivityAssetsFrom('functions')),
    },
    canManageAlbumActions && {
      key: 'edit', label: '修改信息', ariaLabel: '修改相册信息', icon: <IconInfoEdit />, note: '标题/日期/标签',
      onClick: closeAndRunAlbumAction(openEdit),
    },
    canManageAlbumActions && {
      key: 'timeline', label: '编辑时间线', ariaLabel: '编辑时间线环节', icon: <IconTimelineFlow />, note: '环节增删/排序/命名',
      onClick: closeAndRunAlbumAction(() => setTimelineEditVisible(true)),
    },
  ].filter(Boolean);
  const renderAlbumFunctions = anchor => <AlbumFunctionsPopover anchor={anchor} count={compactCountText}
    mediaFilter={mediaFilter} mediaOptions={mediaFilterOptions}
    onMediaChange={key => { setMediaFilter(key); closeActionSheet(); }}
    ownerFilter={currentUser?.id && !readOnly ? {
      checked: onlyOwnUploads, count: ownUploadCount,
      onChange: () => { toggleOwnUploadFilter(); closeActionSheet(); },
    } : null}
    aiMarkings={{ checked: showAILabels, onChange: event => { setShowAILabels(event.target.checked); closeActionSheet(); } }}
    actions={albumActions} description={description} tags={tags} onClose={closeActionSheet}
    dates={[startText && `开始 ${startText}`, createdText && `创建 ${createdText}`, !startText && !createdText && date].filter(Boolean)} />;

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
      <section ref={searchRegion} tabIndex={-1} aria-label="当前相册内检索" className="detail-header detail-header--search-only">
          <div className="detail-header-inner">
            <SearchScopeHeading title={searchKeywordTrimmed || '当前相册内检索'}
              description={searchKeywordTrimmed ? '当前相册内检索' : undefined} />
            {!onFocusHeaderSearch && <div className="detail-search-row">
              <AlbumSearchInput query={searchKeyword} entryKey={route.entry.key} onSubmit={setSearchKeyword} />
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
            {!searching && <SearchCriteria search={searchMeta} />}
            <SearchFeedback search={searchMeta} loading={searching}
              phase={albumSearch.phase} found={images.length}
              unconfirmed={albumSearch.unconfirmed} onUnconfirmed={() => albumSearch.setUnconfirmed(true)}
              onRefresh={albumSearch.refresh} onRelated={() => albumSearch.setRelated(true)} onStrict={() => albumSearch.setRelated(false)} />
            <SearchFailure error={searchError} onRetry={albumSearch.retry} />
          </div>
        </section> :
      null}

      <AlbumActionBar variant={canUploadPhotos ? 'adaptive-album' : 'reader-album'}
      selecting={selectingGallery || canSelectRecommendations} selectedCount={selectedCount} onSelect={albumReady ? toggleDeleteMode : undefined}
      inactive={!albumReady || uploadMode || editVisible || recommendationReview && !canSelectRecommendations}
      selectionContent={canSelectRecommendations ?
        <AlbumSelectionBar count={reviewSelection.selectedIndexes.length}
          allSelected={recommendationIndexes.length > 0 && reviewSelection.selectedIndexes.length === recommendationIndexes.length}
          toggleAllDisabled={!recommendationIndexes.length} onToggleAll={() => reviewSelection.toggleSelection(recommendationIndexes)}
          onStore={stationSelectionRef ? () => storeTransferItems(reviewTransferItems()) : null}
          onTransfer={() => openAlbumTransfer(true)} onDone={exitRecommendationReview} doneLabel="返回相册" /> :
        <AlbumSelectionBar count={selectedCount} allSelected={allSelected} onToggleAll={toggleSelectAll}
        hasUnloadedResults={Boolean(albumSearchOptions && albumSearch.hasMore)} toggleAllDisabled={!mediaFilteredIndexes.length}
        onStore={stationSelectionRef ? () => storeTransferItems(selectedTransferItems()) : null}
        onDone={toggleDeleteMode} onTransfer={canUploadPhotos ? () => openAlbumTransfer() : null}
        onDownload={canPackDownload ? packDownloadSelected : null} onSelectOwn={canDeletePhotos && ownPhotosOnly ? selectOwnUploads : null}
        onMoveSection={uploadTimelineSections.length && canEditPhotos ? () => setMoveSectionVisible(true) : null}
        assigningSection={assigningSection} onDelete={canDeletePhotos ? confirmDelete : null}
        deleteDisabled={deletingPhotos || !canDeleteSelection} functionsRef={albumFunctionsRef}
        onFunctions={() => setActionSheetOpen(true)} />}
      functionsOpen={actionSheetOpen} functionsRef={albumFunctionsRef} renderFunctions={renderAlbumFunctions}
      onFunctionsOpenChange={(open, details) => {
        if (!open && details.event && isComposingKey(details.event)) details.cancel();
        else setActionSheetOpen(open);
      }}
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

      <AlbumPhotoTransferReceipt receipt={albumTransferReceipt} placement="album" onDismiss={event => {
        if (event.detail === 0) {
          document.querySelector('.album-batch-primary:enabled, .album-action-bar__select')?.focus({ preventScroll: true });
        }
        setAlbumTransferReceipt(null);
      }} />

      {selectingGallery && createPortal(<div ref={actionSheetLayerRef}>
        {actionSheetOpen && <button type="button" className="detail-actions-backdrop" onClick={closeActionSheet}
          tabIndex={-1} aria-label="关闭相册操作" />}
        <div ref={actionSheetRef} className={`detail-actions-sheet${actionSheetOpen ? ' is-open' : ''}`}
          role="dialog" aria-label="相册操作" aria-modal="true" aria-hidden={!actionSheetOpen} inert={!actionSheetOpen}
          onKeyDown={handleActionSheetKey}>
          {renderAlbumFunctions()}
        </div>
      </div>, document.body)}

      {originLabel ?
      <div className="detail-copy-origin" aria-label="相册来源">
          <span>来自 {originLabel}</span>
          {latestShare.sharedByName ? <span>分享人 {latestShare.sharedByName}</span> : null}
        </div> :
      null}

      {albumReady && !readOnly ?
      <ExternalImportStatus
        projectId={projectId}
        loading={Boolean(albumSearchOptions)}
        initialPhotoCursor={importedPhotoCursor}
        refreshKey={externalImportRefreshKey}
        onPhotos={appendImportedPhotos}
        onSections={mergeImportedSections}
        onSourceTitle={applyImportedSourceTitle} /> :

      null}

      {recommendationReview && <AlbumRecommendationReview scope={reviewScopeLabel} count={recommendationIndexes.length}
        pending={recommendationScope.pending} loading={reviewLoading} videoOnly={mediaFilter === 'video'}
        canSelect={canSelectRecommendations} onExit={exitRecommendationReview} />}

      <div className="detail-gallery-layout">
      {activityProjectId && (!detailSearchVisible || searchKeywordTrimmed) && !albumSearch.unconfirmed && !recommendationReview &&
        !selectingGallery && !uploadMode && !onlyOwnUploads && mediaFilter !== 'video' &&
        <AlbumArticles key={`${activityProjectId}:${shareUnitId}:${currentUser.id}:${compactArticles}:${searchKeywordTrimmed}`}
          query={searchKeywordTrimmed} onSearchReports={setReportHits}
          compact={compactArticles} previewing={viewerVisible} reviewing={Boolean(activityAssetsFrom)} toggleRef={articlesToggleRef}
          onReview={() => setActivityAssetsFrom('articles')}
          scope={reportScope} onWrite={onWriteReport}
          inspector={!viewerAccessDenied && publicationOutlet && {
            outlet: publicationOutlet, photoId: currentViewerPhotoId,
            remember: () => {
              publicationOrigin.current = viewerSeq && {
                key: route.entry.key, projectId, label: viewerSeq.label,
                photoIds: viewerSeq.indexes.map(index => getPhotoRecordId(photoMetas[index])).filter(Boolean),
              };
            },
          }}
          projectId={activityProjectId} albumTitle={title} photos={photoMetas} onPreview={(index, indexes) => {
            if (openViewerAt(index)) setViewerSeq({ label: '文章配图', indexes });
          }} />}

      <div
        className={`detail-gallery ${searchKeywordTrimmed ? 'detail-gallery--search' : ''} ${galleryMode === 'masonry' && !searchKeywordTrimmed ? 'detail-gallery--masonry' : 'detail-gallery--grid'} ${useTimelineGallery ? 'detail-gallery--timeline' : ''}${recommendationReview ? ' detail-gallery--recommendations' : ''}`}
        ref={galleryRef}>
        
        {loading &&
        <div className="detail-loading-state">
            <HexLoader size={60} className="detail-loading-mark" />
            <div className="detail-loading-title">正在加载相册</div>
            <div className="detail-loading-subtitle">照片马上出现</div>
          </div>
        }

        {galleryError && <div role="alert">
          {galleryChangesSaved && <p>修改已保存，相册信息暂未刷新</p>}
          <Text type="danger">{galleryError}</Text>
          {!accessLost && <Button ref={galleryRetryRef} aria-disabled={galleryPhase !== 'failed'}
            onClick={retryGallery}>重试加载相册</Button>}
        </div>}
        {canBrowse && galleryPhase === 'partial' && <p role="status">正在加载整册，可先浏览已显示的照片</p>}
        {canBrowse && !albumReady && !detailSearchVisible && <Button size="small"
          onClick={onFocusHeaderSearch || (() => setSearchOpen(true))}>搜索照片</Button>}

        {!loading && !error && images.length === 0 && searching ? <SearchSkeleton square /> : null}
        {!recommendationReview && (albumReady || (canBrowse && albumSearchOptions)) && !searching && !searchError && !images.length &&
          (searchKeywordTrimmed ? <SearchEmpty search={searchMeta} unconfirmed={albumSearch.unconfirmed}
            reports={reportHits?.query === searchKeywordTrimmed ? reportHits : null} /> : <Empty description="该项目暂无图片" />)}

        {!recommendationReview && albumReady && images.length > 0 && mediaFilteredIndexes.length === 0 &&
        <div style={{ width: '100%', display: 'flex', justifyContent: 'center', padding: '60px 0' }}>
            <Empty description={onlyOwnUploads ? mediaFilter === 'all' ? '你还没有在这个相册上传照片或视频' : `没有你上传的${mediaFilterLabel}` :
          mediaFilter === 'video' ? '当前相册暂无视频' : '当前相册暂无照片'} />
          </div>
        }

        {canBrowse && (
        useTimelineGallery ?
        <div className="detail-timeline-layout">
              <AlbumTimelineRail groups={timelineGalleryGroups} mobile={isMobile}
                waitingForAlbum={!albumReady && galleryPhase !== 'failed'} jumpScope={JSON.stringify([route.entry.key, galleryFilterKey])}
                photoDragActive={photoDragActive} fileDragActive={fileDragActive}
                dropKey={railDropKey} setDropKey={setRailDropKey} onDrop={handleRailDrop} />
              <div className="detail-timeline-gallery">
                {timelineGalleryGroups.map((group) => {
              const sectionRailKey = group.key || group.id || group.name;
              const hasSectionBucket = group.id || group.key === '__uncategorized__';
              const sectionIndexes = hasSectionBucket ? timelineIndex.indexesBySection.get(group.id) : undefined;
              const sectionPhotoCount = sectionIndexes?.length ?? 0;
              const selectedSectionPhotoCount = hasSectionBucket ? selectedTimelineCounts.get(group.id) ?? 0 : 0;
              const sectionAllSelected = sectionPhotoCount > 0 && selectedSectionPhotoCount === sectionPhotoCount;
              const sectionPartiallySelected = selectedSectionPhotoCount > 0 && !sectionAllSelected;
              return (
                <section
                  id={group.domId}
                  tabIndex={-1}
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
                        {selectingGallery && sectionPhotoCount ?
                      <label
                        className="detail-timeline-section-selectall"
                        title={sectionAllSelected ? `取消全选${group.name}` : `全选${group.name}`}
                        onClick={(event) => event.stopPropagation()}>
                        
                            <input
                          type="checkbox"
                          className="mamage-photo-check-input"
                          style={{ width: 18, height: 18, clipPath: 'none', zIndex: 1, cursor: 'pointer' }}
                          checked={sectionAllSelected}
                          ref={(node) => {if (node) node.indeterminate = sectionPartiallySelected;}}
                          onChange={() => { if (isAlbumReady()) toggleSelection(sectionIndexes); }}
                          aria-label={`${sectionAllSelected ? '取消全选' : '全选'}${group.name}`} />
                        
                            <span className="mamage-photo-checkmark" aria-hidden="true" />
                            <span>全选</span>
                          </label> :
                      null}
                        {group.sectionTime ? <em>{group.sectionTime}</em> : null}
                      </div>
                      <span className="detail-timeline-count">{selectingGallery ? sectionPhotoCount : group.items.length} 张</span>
                    </div>
                    {group.items.length ? renderGalleryWindow(group.items, true) :
                  <div
                    className={`detail-timeline-empty${isMobile ? ' is-mobile-upload' : photoDragActive || fileDragActive ? ' is-drop-ready' : ''}`}
                    onDragOver={(e) => {if (photoDragActive || fileDragActive) {e.preventDefault();e.dataTransfer.dropEffect = fileDragActive ? 'copy' : 'move';}}}
                    onDrop={(e) => handleRailDrop(e, group)}>
                    
                        {fileDragActive ? '松手上传到该环节' : photoDragActive ? '松手移入该环节' :
                          !albumReady ? galleryPhase === 'failed' ? '相册尚未读完，重试后可核对该环节' : '正在加载该环节的照片' :
                          mediaFilter !== 'all' || onlyOwnUploads ? '当前筛选下该环节暂无照片' :
                          isMobile ? '该环节暂无照片' : '该环节暂无照片 · 可拖拽照片移入'}
                      </div>
                  }
                  </section>);

            })}
              </div>
            </div> :
        visiblePhotoItems.length > 0 && renderGalleryWindow(visiblePhotoItems))

        }
        {!loading && !error && hasMoreGalleryPhotos ?
        <div className="detail-gallery-more" ref={galleryMoreRef}>
            <Button type="tertiary" onClick={loadMoreGalleryPhotos}>
              加载更多{!recommendationReview && mediaFilter === 'video' ? '视频' : '照片'}（已显示 {visiblePhotoCount} / {galleryIndexes.length}）
            </Button>
          </div> :
        null}
        {searchKeywordTrimmed && !hasMoreGalleryPhotos && albumSearch.hasMore ? <div className="detail-gallery-more">
          <Button disabled={searching} loading={searching} onClick={albumSearch.loadMore}
          aria-label="加载更多检索结果">加载更多检索结果{Number.isFinite(albumSearch.total) ? `（已检索 ${images.length} / ${albumSearch.total}）` : ''}</Button>
        </div> : null}
        {albumTransfer && <AlbumPhotoTransferDialog {...albumTransfer}
          onClose={() => setAlbumTransfer(null)} onComplete={handleAlbumTransferComplete} />}

        {activityAssetsFrom && activityProjectId && (ActivityAssetsPanel ? <ActivityAssetsPanel
          key={`${activityProjectId}:${shareUnitId}:${currentUser.id}`}
          projectId={activityProjectId} albumTitle={title} albumDate={eventDateKey(resolvedProject?.eventDate)}
          onClose={closeActivityAssets} /> : <AlbumFormModal visible title="活动资料" width={600}
          onCancel={closeActivityAssets} footer={null}>
          {activityLoadFailed ? <div role="alert">活动资料加载失败。 <Button onClick={retryActivity}>重试加载活动资料</Button></div>
            : <p role="status">正在加载活动资料…</p>}
        </AlbumFormModal>)}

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
          visible={canBrowse && editVisible}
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
          onClose={() => {
            setTimelineEditVisible(false);
            focusAlbumControlAfterRender(() => albumFunctionsRef.current, { preventScroll: true });
          }} />}

        {/* 选中照片移入环节弹窗 */}
        <Modal
          title={`移入环节（已选 ${selectedCount} 张）`}
          className="detail-edit-modal"
          visible={canBrowse && moveSectionVisible}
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
          visible={canBrowse && simModalVisible}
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
                // The batch preview doesn't carry scores or quality labels.
                const rankedMembers = g.some(id => simPhotos[id]?.previewOnly) ? [] : g;
                const { topIds, lowerIds } = rankSimilarPhotos(rankedMembers, simPhotos);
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
                        projectId={projectId} projectTitle={title} workspaceId={galleryUnitId} showStationAction={showPhotoStationAction} demo={readOnly}
                        best={topIds.has(String(id))} tied={topIds.size > 1}
                        selectable={canDeletePhotos && canDeleteItem(simPhotos[id])} selecting={simDeleteMode}
                        selected={Boolean(simSelectedMap[String(id)])} deleting={simDeleting}
                        onToggle={toggleSimSelect} onDelete={confirmSimDeleteOne}
                        onOpen={event => {
                          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                          const index = photoMetas.findIndex(photo => getPhotoRecordId(photo) === String(id));
                          if (index < 0) return;
                          event.preventDefault();
                          closeSimilarityModal();
                          openViewerAt(index);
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
          visible={albumReady && externalImportVisible}
          onClose={() => setExternalImportVisible(false)}
          projectId={projectId}
          onStarted={() => setExternalImportRefreshKey((value) => value + 1)} />
        

        <AlbumFormModal
          title="上传照片与视频"
          presentation="dock"
          originRef={uploadDockRef}
          visible={canBrowse && uploadMode}
          onOk={confirmUpload}
          onCancel={uploading ? () => Toast.warning('正在上传，请等待完成') : cancelUpload}
          okButtonProps={{
            loading: uploading,
            disabled: checkingFiles || selectingRecovery || !stagingFiles.length || uploadTimelineEnabled && uploadTimelineSections.length && hasUnassignedStagedFiles
          }}
          footer={review.length && !stagingFiles.length ? <Button type="primary" disabled={uploading} onClick={cancelUpload}>完成</Button> : undefined}
          okText={staged.some(row => row.needsReceipt) ? '核对并重试' : '确认上传'}
          cancelText="取消"
          closable={!uploading}
          width={isMobile ? 'calc(100vw - 12px)' : 720}
          className="detail-upload-modal">

          <DetailUploadBody isMobile={isMobile} sections={uploadTimelineSections}
            selectedId={selectedUploadSectionId} onSelect={setSelectedUploadSectionId}
            staging={staging} uploading={uploading} progress={uploadProgress} projectId={projectId}
            onPick={() => fileInputRef.current?.click()} onFiles={handleFilesSelected}
            onRemove={key => { remove(key); setUploadProgress(null); }}
            recoveryScope={recoveryScope}
            recoveryCount={recoveryRecords.filter(canReplayPhotoUpload).length}
            manualRecoveryCount={recoveryRecords.filter(record => !canReplayPhotoUpload(record)).length}
            recoveryHint={recoveryHint} selectingRecovery={selectingRecovery}
            onRecover={recoverSelectedPhotos} onDiscardRecovery={discardPhotoRecovery} />
        </AlbumFormModal>

        <Modal
          title="人物信息"
          className="person-sheet-modal"
          visible={canBrowse && facePersonVisible}
          onCancel={closeFacePersonModal}
          closable={!faceSplitSubmitting}
          footer={null}
          zIndex={10050}
          width={isMobile ? 'calc(100vw - 12px)' : 760}
          bodyStyle={{ maxHeight: isMobile ? '72vh' : '70vh', overflowY: 'auto' }}>
          
          {facePersonLoading ?
          <div className="person-sheet-progress" role="status"><span aria-hidden="true" />正在读取人物资料…</div> :
          null}

          {facePersonError && !facePersonNameConflict?.candidates ?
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
            const source = facePersonData.sourceFace;
            const sourceId = source?.photoId || source?.raw?.photoId;
            const natural = viewerImageNaturalMap[sourceId];
            const region = sourceId && String(sourceId) === String(heroPhoto?.photoId || heroPhoto?.id)
              ? thumbnailRegion({ bbox_x: source.left, bbox_y: source.top, bbox_w: source.width, bbox_h: source.height,
                bbox_unit: source.unit, image_width: source.imageWidth || natural?.width, image_height: source.imageHeight || natural?.height })
              : null;

            const referenceFace = {
              avatarDataUrl: facePersonData.avatarDataUrl, thumbUrl: heroPhoto?.thumbUrl || heroPhoto?.url,
              photoTitle: facePersonData.displayName, thumbnailRegion: region,
            };

            return (
              <div className="person-sheet">
                  {!faceSplitMode && <div className="person-sheet-hero">
                    <div className="person-sheet-avatar">
                      <FaceThumbnail key={facePersonData.faceId || facePersonData.personId} emptyText="无头像" face={referenceFace} />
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
                        theme="light"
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
                  </div>}

                  {!faceSplitMode && faceLabelChoices?.length > 0 && <FaceLabelChoice
                    key={`${facePersonData.faceId}-${facePersonNameConflict?.name || ''}`}
                    name={facePersonNameConflict?.name} candidates={faceLabelChoices} saving={facePersonSaving}
                    error={facePersonNameConflict?.candidates ? facePersonError : ''}
                    onConfirm={id => saveFacePersonName(id, !facePersonNameConflict?.candidates)} />}

                  {!faceSplitMode && !faceMergeVisible && canSplitFacePerson && !facePersonLoading && !facePersonData.readFailed && facePersonData.personId ?
                <div className="person-sheet-face-actions">
                      <Button size="small" theme="light" onClick={() => {setFacePersonNameConflict(null);setFaceMergeVisible(true);}}>合并人物</Button>
                      {facePersonData.photoTotal >= 2 ?
                  <Button size="small" theme="light" onClick={() => startFaceSplit()} loading={faceSplitLoading}>拆分人物</Button> :
                  null}
                    </div> :
                null}

                  {faceMergeVisible && facePersonData.personId ?
                <FacePersonMerge currentPerson={facePersonData} initialQuery={facePersonNameConflict?.name || ''} onCancel={() => setFaceMergeVisible(false)} onMerged={result => handleFacePersonsMerged(result, profileRequest)} onProfileSaved={handlePersonProfileSaved} /> :
                null}

                  {faceSplitMode === 'select' ?
                <PersonFaceReview stage="select" name={facePersonData.displayName} referenceFace={referenceFace}>
                    {inspect => <>
                      {faceSplitError ?
                  <div className="person-split-error" role="alert"><Text type="danger">{faceSplitError}</Text></div> :
                  null}
                      {faceSplitLoading ?
                  <div className="person-split-loading"><Text type="tertiary">正在整理该人物的人脸…</Text></div> :

                  <>
                          <div className={faceSplitFaces.length ? "person-split-grid face-review-select-grid" : "person-split-grid"} ref={faceSplitGridRef}>
                            {faceSplitFaces.map(face => <SplitFaceButton key={face.faceId} face={face} mode="seed"
                              selected={faceSplitSeedIds.has(String(face.faceId))} onToggle={toggleFaceSplitSeed} onInspect={inspect} disabled={faceSplitPreviewing} />)}
                            {!faceSplitFaces.length && (faceSplitError
                              ? <Button size="small" onClick={() => startFaceSplit(faceSplitResumeRef.current)}>重新读取人脸</Button>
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
                        <span className="face-review-muted" role="status">已选 {faceSplitSeedIds.size} 张</span>
                        <div className="person-split-actions-btns">
                          <Button size="small" theme="borderless" onClick={resetFaceSplitState}>取消</Button>
                          <Button
                        size="small"
                        theme="solid"
                        type="primary"
                        disabled={!faceSplitSeedIds.size || faceSplitLoadingMore}
                        loading={faceSplitPreviewing}
                        onClick={runFaceSplitPreview}>
                        
                            智能拆分预览
                          </Button>
                        </div>
                      </div>
                    </>}
                  </PersonFaceReview> :
                null}

                  {faceSplitMode === 'preview' && splitSelection ? (() => {
                  const {moveList, totalFaces, visibleTotal} = splitSelection;
                  return (
                    <PersonFaceReview stage="preview" name={facePersonData.displayName} referenceFace={referenceFace}>
                      {inspect => <>
                        {faceSplitError ?
                      <div className="person-split-error" role="alert"><Text type="danger">{faceSplitError}</Text></div> :
                      null}
                        <FaceSplitGroups selection={splitSelection} seeds={faceSplitSeedIds}
                          personName={facePersonData.displayName}
                          outsidePreview={Math.max(0, visibleTotal - totalFaces)} onInspect={inspect}
                          disabled={faceSplitConfirming || Boolean(faceSplitSubmitting)} onToggle={toggleFaceSplitMove} />
                        <div className="person-split-name">
                          <Input
                          value={faceSplitNewName}
                          disabled={faceSplitConfirming || Boolean(faceSplitSubmitting)}
                          onChange={(v) => setFaceSplitNewName(v)}
                          placeholder="新人物姓名（可选，可稍后再改）"
                          maxLength={80} />
                        
                        </div>
                        {faceSplitConfirming ?
                      <div className="person-split-confirm" role="alertdialog" aria-label="确认拆分"
                      aria-describedby="person-split-confirm-description" tabIndex={-1} ref={faceSplitConfirmRef}>
                            <strong>确认拆分</strong>
                            <p id="person-split-confirm-description">从「{facePersonData.displayName || `人物#${facePersonData.personId}`}」拆出 {moveList.length} 张脸到{faceSplitNewName.trim() ? `「${faceSplitNewName.trim()}」` : '新人物'}，原人物保留 {Math.max(0, visibleTotal - moveList.length)} 张。不会删除照片。</p>
                            <div className="person-split-actions-btns">
                              <Button size="small" theme="borderless" disabled={Boolean(faceSplitSubmitting)}
                          onClick={() => {
                            focusAfterSplitRead(() => faceSplitPreviewActionsRef.current?.querySelector('.face-review-confirm-opener'));
                            setFaceSplitConfirming(false);
                          }}>返回检查</Button>
                              {visibleTotal - moveList.length > 1 && <Button size="small" theme="light"
                                disabled={faceSplitSubmitting === 'save'} loading={faceSplitSubmitting === 'continue'}
                                onClick={() => confirmFaceSplit(true)}>保存并继续核对</Button>}
                              <Button size="small" theme="solid" type="danger" disabled={faceSplitSubmitting === 'continue'}
                                loading={faceSplitSubmitting === 'save'} onClick={() => confirmFaceSplit()}>确认并保存</Button>
                            </div>
                          </div> :
                      <div className="person-split-actions face-review-preview-actions" ref={faceSplitPreviewActionsRef}>
                          <div className="person-split-actions-btns">
                            <Button size="small" theme="borderless" onClick={() => setFaceSplitMode('select')}>返回重选</Button>
                            <Button
                            size="small"
                            theme="solid"
                            type="primary"
                            className="face-review-confirm-opener"
                            disabled={!moveList.length}
                            onClick={() => confirmFaceSplit()}>
                            
                              确认拆分
                            </Button>
                          </div>
                        </div>}
                      </>}
                    </PersonFaceReview>);

                })() : null}

                  {facePersonVisible && !faceSplitMode && !faceMergeVisible && !facePersonLoading && !facePersonData.readFailed
                    && canReadPersonActivities && facePersonData.profilePersonId && <PersonActivities
                      key={`${currentUser.id}:${shareUnitId}:${activityProjectId}:${facePersonData.profilePersonId}`}
                      personId={facePersonData.profilePersonId} onLeave={closeFacePersonModal} />}

                  {!faceSplitMode && !faceMergeVisible && relatedPhotos.length > 0 ?
                <div className="person-sheet-grid">
                      {relatedPhotos.map((item, idx) => {
                    const thumb = item.thumbUrl || item.url || '';
                    const titleText = item.title || `照片 ${idx + 1}`;
                    const albumLabel = item.projectName || (item.projectId ? `相册 #${item.projectId}` : '来源相册未记录');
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
                              <PhotoAlbumLink className={item.projectId ? 'person-sheet-album-link' : 'person-sheet-card-title'}
                                projectId={item.projectId} photoId={item.photoId || item.id} demo={readOnly}
                                target="_blank" rel="noopener noreferrer" title="跳转相册">{albumLabel}</PhotoAlbumLink>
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
        {canBrowse && viewerVisible ? createPortal(
          <div ref={dialogRef} tabIndex={-1} className="viewer-overlay viewer-overlay--workspace is-open" {...viewerAppearance.surfaceProps} onClick={closeViewer} role="dialog" aria-modal="true" aria-label="媒体查看器">
            <div className="mamage-dynamic-backdrop viewer-backdrop" aria-hidden="true" />
            <div className={`viewer-wrap${viewerDetailsVisible || viewerToneVisible || viewerToneLoading ? ' has-details' : ''}${viewerToneVisible || viewerToneLoading ? ' has-tone-editor' : ''}`} style={{ '--viewer-direction': viewerDirection }}>
              {/* 顶部状态栏：关闭+计数+摄影师·环节 | AI 分+推荐+原图开关（只读状态集中于此） */}
              <div className="viewer-topbar" onClick={(e) => e.stopPropagation()}>
                <div className="viewer-topbar-left">
                  <button ref={closeButtonRef} type="button" className="viewer-topbar-close" aria-label="关闭" onClick={() => closeViewer()}>
                    <IconClose />
                  </button>
                  <span className="viewer-topbar-counter">
                    {activeViewerSeq && sequencePosition >= 0 ?
                    `${sequencePosition + 1} / ${sequenceLength} · ${viewerSeq ? viewerSeq.label : recommendationReview ? 'AI 推荐照片' : '我上传的'}` :
                    `${Math.min(viewerIndex + 1, images.length)} / ${images.length}`}
                  </span>
                  <strong className="viewer-topbar-title" title={!viewerAccessDenied ? currentViewerMeta?.title || '' : ''}>
                    {(!viewerAccessDenied && currentViewerMeta?.title) || (currentViewerIsVideo ? '视频预览' : '照片预览')}
                  </strong>
                  {!viewerAccessDenied && viewerCredit && <span className="viewer-topbar-meta" title={viewerCredit}>{viewerCredit}</span>}
                </div>
                <div className="viewer-topbar-right">
                  {!viewerAccessDenied && <PhotoSelectionBadges viewer photo={currentViewerMeta} aiLabel={!currentViewerIsVideo && showGalleryAiLabels && viewerInfo?.aiLabel}
                    recommended={viewerRecommended} />}
                  {!viewerAccessDenied && !currentViewerIsVideo && photoMetas && photoMetas[viewerIndex] ?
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
                          {viewerAccessDenied ? <div role="status" className="viewer-video-processing">当前媒体已无法访问</div> : currentViewerIsVideo ? (
                            viewerMediaSrc ? <video ref={viewerVideoRef} src={viewerMediaSrc} className="viewer-carousel-img viewer-carousel-video"
                              controls playsInline preload="metadata" onError={viewerDirectMedia.onError} onLoadedMetadata={event => {
                                handleViewerImageLoad(currentViewerPhotoId, event, searchKeywordTrimmed && currentViewerMeta?.matchEvidence);
                                viewerDirectMedia.resumeVideo(event.currentTarget);
                              }} />
                              : <div className="viewer-carousel-img viewer-video-processing">
                                {getVideoUploadState(currentViewerMeta) === 'failed' ? '视频处理失败' : '视频转码中，稍后可播放'}
                              </div>
                          ) : <ViewerToneImage
                            src={viewerMediaSrc} photoId={currentViewerPhotoId} adjustments={viewerAdjustments}
                            exact={!isDefaultPhotoAdjustments(viewerAdjustments)} exactViewer revision={viewerRow?.editRevision}
                            interactive={viewerToneActive && Boolean(PhotoToneControls)} workingToneSource={viewerToneActive ? toneSource.promise : undefined}
                            comparison={viewerToneHoldingOriginal ? 'original' : viewerToneComparison}
                            cropMode={viewerToneMode === 'crop'} cropAspect={viewerToneAspect} editingDisabled={viewerToneSaving}
                            onCropChange={crop => updateToneDraft('crop', crop)} onCropStart={beginToneGesture}
                            onCropEnd={() => { toneGestureRef.current = false; }} onSourceSize={setViewerToneSourceSize}
                            faces={viewerToneVisible ? currentViewerFaces : undefined} onAnalysis={receiveToneAnalysis} onToneError={receiveToneError}
                            maxSize={viewerShowOriginal ? 2600 : 1600} pixelVariant={viewerShowOriginal ? 'original' : 'thumb'}
                            alt={currentViewerMeta?.description || currentViewerMeta?.title || `相册照片 ${viewerIndex + 1}`}
                            className={`viewer-carousel-img${viewerEnableOpenZoom ? ' viewer-img--open-zoom' : ''}`}
                            style={getPhotoAdjustmentStyle(viewerAdjustments)} onError={viewerDirectMedia.onError}
                            onLoad={event => handleViewerImageLoad(currentViewerPhotoId, event)} />}
                          {!currentViewerIsVideo && viewerFaceOverlayVisible && !viewerToneVisible && currentViewerFaces.length > 0 ? (
                            <div className="viewer-face-layer">
                              {currentViewerFaces.map((face, index) => {
                                const style = getViewerFaceBoxStyle(face, currentViewerPhotoId);
                                if (face.previewOnly) return <span key={index} className="viewer-face-box is-preview" style={style}
                                  role="img" aria-label="本机检测到的人脸位置，未关联人物档案">
                                  <span className="viewer-face-box-label">本机检测</span>
                                </span>;
                                const label = face.label || `人脸#${face.faceNo || index + 1}`;
                                return <button key={face.faceId || index} type="button" className="viewer-face-box"
                                  style={style} title={label}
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

              {!viewerAccessDenied && (viewerToneActive || viewerToneLoading) && !currentViewerIsVideo && photoMetas && photoMetas[viewerIndex] ?
              <GlassReveal open className="viewer-panel-slot">
                {viewerToneVisible && PhotoToneControls ? <PhotoToneControls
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
                  onClose={dismissToneEditor}
                  onUndo={undoViewerTone} onRedo={redoViewerTone}
                  canUndo={viewerToneHistory.past.length > 0} canRedo={viewerToneHistory.future.length > 0}
                  histogram={<HistogramView histogram={viewerToneAnalysis?.adjustedHistogram} />} /> :
                  <section className="viewer-tone-panel glass-reveal-surface" aria-label="照片编辑工具" onClick={event => event.stopPropagation()}>
                    <div className="viewer-sidebar-head">
                      {toneControlsFailed ? <p role="alert">照片编辑工具加载失败。 <Button onClick={retryToneControls}>重试加载编辑工具</Button></p>
                        : <p role="status">正在加载照片编辑工具…</p>}
                      <Button onClick={dismissToneEditor}>关闭编辑工具</Button>
                    </div>
                  </section>}
                
                </GlassReveal> :
              null}

              {/* 底部信息+操作坞：语义信息卡 + 一条图标操作栏，全部集中在此 */}
              <div className="viewer-dock" onClick={(e) => e.stopPropagation()}>
                <ViewerInfoPanel id="viewer-details-panel" photoKey={currentViewerPhotoId || viewerIndex}
                  mediaLabel={currentViewerIsVideo ? '视频' : '照片'} filename={!viewerAccessDenied ? currentViewerMeta?.originalFilename || currentViewerMeta?.title : undefined}
                  open={viewerInfoOpen} onClose={() => {
                    setViewerDetailsVisible(false);
                    viewerInfoButtonRef.current?.focus({ preventScroll: true });
                  }}>
                {!viewerAccessDenied && photoMetas && photoMetas[viewerIndex] ? (() => {
                      const meta = currentViewerMeta;
                      const state = getPhotoSemanticState(meta, Boolean(freshViewerPhoto));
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
                          
                          {activityProjectId && !currentViewerIsVideo && !detailSearchVisible &&
                            viewerInfoOpen && <div ref={setPublicationOutlet} className="viewer-publication-slot" />}
                          {editable ?
                          <PhotoMetadataEditor editor={photoEditor} photo={meta} /> :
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
                              active={viewerInfoOpen}
                              loadPeople={readOnly ? undefined : albumReads.people} />
                            
                              {(() => {
                              const meta = currentViewerMeta;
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
                </ViewerInfoPanel>
                <div className="viewer-dock-actions" role="toolbar" aria-label="媒体操作">
                  {images.length > 1 ? <>
                    <button type="button" className="viewer-dock-btn viewer-step-btn" onClick={() => navigateViewer(-1)} aria-label="上一张" title="上一张"><IconChevronLeft /></button>
                    <button type="button" className="viewer-dock-btn viewer-step-btn" onClick={() => navigateViewer(1)} aria-label="下一张" title="下一张"><IconChevronRight /></button>
                    <span className="viewer-dock-divider" aria-hidden="true" />
                  </> : null}
                  {!viewerAccessDenied && albumReady && !readOnly && !currentViewerIsVideo && photoMetas && photoMetas[viewerIndex] &&
                  <button
                    type="button"
                    className={`viewer-dock-btn${viewerFaceOverlayVisible ? ' is-active' : ''}`}
                    title={viewerFaceOverlayVisible ? '隐藏人脸框' : '显示人脸框'}
                    aria-pressed={viewerFaceOverlayVisible}
                    onClick={(e) => {e.stopPropagation();handleDetectViewerFaces();}}>
                    
                      <IconFaceScan />
                      <span>人脸框</span>
                    </button>
                  }
                  {!viewerAccessDenied && !readOnly && !currentViewerIsVideo && canEditPhotos && canEditItem(currentViewerMeta) &&
                  <button
                    type="button"
                    ref={viewerToneButtonRef}
                    className={`viewer-dock-btn${viewerToneVisible || viewerToneLoading ? ' is-active' : ''}`}
                    title={viewerToneVisible || viewerToneLoading ? '关闭调色' : '调色'}
                    onClick={(e) => {e.stopPropagation();openToneEditor();}}>
                    
                      <IconSliders />
                      <span>调色</span>
                    </button>
                  }
                  <ViewerInfoButton ref={viewerInfoButtonRef} open={viewerInfoOpen} controls="viewer-details-panel"
                    onClick={() => { setViewerDetailsVisible(!viewerInfoOpen); closeToneEditor(); }} />
                  {!viewerAccessDenied && currentViewerPhotoId && canEditTags && canEditItem(currentViewerMeta) &&
                    <button type="button" className={`viewer-dock-btn${viewerRecommended ? ' is-active' : ''}`}
                      aria-label="人工推荐" aria-pressed={viewerRecommended} title={viewerRecommended ? '取消人工推荐' : '添加人工推荐'}
                      disabled={viewerEditSaving}
                      onClick={event => { event.stopPropagation(); photoEditor.setRecommended(!viewerRecommended); }}>
                      <IconStar filled={viewerRecommended} /><span>推荐</span>
                    </button>}
                  {!viewerAccessDenied && GROUP_RESCUE_VISIBLE && !readOnly && !currentViewerIsVideo && canEditPhotos && isGroupPhotoMeta(photoMetas?.[viewerIndex]) ?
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
                    disabled={viewerAccessDenied || !albumReady || viewerToneVisible && (viewerToneAnalyzing || Boolean(viewerToneError))}
                    onClick={event => {
                      event.stopPropagation();
                      downloadOne(viewerIndex, { adjustments: viewerToneVisible ? viewerToneDraft : undefined,
                        forceOriginal: viewerToneVisible ? viewerToneComparing || viewerToneHoldingOriginal : viewerShowOriginal });
                    }}>
                    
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
          visible={albumReady && findMeOpen}
          mode="album"
          projectId={projectId}
          onClose={() => setFindMeOpen(false)}
          onPickPhoto={handleFindMePick} />
        {canBrowse && findMePreview?.projectId === projectId && <FindMePhotoPreview matches={findMePreview.matches}
          position={findMePreview.position} onClose={() => setFindMePreview(null)} />}
      </div>
      </div>
    </div>);

}

// 守卫必须在 hooks 之前：直接在主组件里提前 return 会让 hooks 变成条件调用。
function ProjectDetail(props) {
  if (!props.projectId) return null;
  const scope = JSON.stringify([props.projectId, props.currentUser?.id, props.currentUser?.organization_id ?? props.currentUser?.organizationId,
    props.shareUnitId === undefined ? props.currentUser?.activeUnitId : props.shareUnitId, Boolean(props.readOnly)]);
  return <ProjectDetailInner key={scope} {...props} />;
}

export default ProjectDetail;
