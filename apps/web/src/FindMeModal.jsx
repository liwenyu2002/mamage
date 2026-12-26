// src/FindMeModal.jsx
// 拍照找我（相册页 / 公开分享页共用）：拍摄或上传单人照 → 服务端人脸匹配 → 命中照片网格。
// mode='album' 需 projectId(带登录态)；mode='share' 需 shareCode(公开,无需登录)。
// MaMage 不保存自拍；统一模型平台的调用日志留存见隐私说明。
import React from 'react';
import './FindMeModal.css';
import { Camera, Images } from 'lucide-react';
import { Modal, Button } from './ui';
import { IconFaceScan } from './ui/icons';
import { searchByFace } from './services/faceSearchService';
import { rewriteMediaUrlsDeep } from './services/request';

const ERR_TEXT = {
  NO_FACE: '未检测到人脸，请换一张清晰的正脸照片',
  MULTIPLE_FACES: null, // 动态拼 count
  NO_EMBEDDING: '人脸太模糊，请换一张更清晰的照片',
  IMAGE_DECODE_FAILED: '图片无法解析，请换一张（支持 JPG/PNG/HEIC）',
  FILE_TOO_LARGE: '图片超过 20MB，请压缩后再试',
  RATE_LIMITED: '操作太频繁，请稍等一分钟再试',
  FACE_SERVICE_UNAVAILABLE: '识别服务暂时不可用，请稍后再试',
  EMPTY_SCOPE: '这里还没有可匹配的照片',
  NOT_FOUND: '此分享或相册已不可访问',
  PROJECT_NOT_FOUND: '此相册已不可访问，请确认相册仍与你共享',
  EXPIRED: '此分享链接已过期，请联系分享者',
  REVOKED: '此分享链接已被撤销，请联系分享者',
};

const FIND_ME_MAX_SIDE = 1600;
// 拍照找我只需要用于人脸检索，不应把原始相机大图带上网络。
// 使用十进制 1,000,000 bytes，确保浏览器和移动端都能稳定显示为 1MB 以内。
const FIND_ME_TARGET_BYTES = 1_000_000;

function shouldUseNativeCameraPicker() {
  if (typeof navigator === 'undefined') return false;
  if (typeof navigator.userAgentData?.mobile === 'boolean') return navigator.userAgentData.mobile;
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}

function loadFindMeImage(file) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => loadFindMeImageElement(file));
  }
  return loadFindMeImageElement(file);
}

function loadFindMeImageElement(file) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('FIND_ME_IMAGE_DECODE_FAILED'));
    };
    image.src = objectUrl;
  });
}

function canvasToJpegBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('FIND_ME_IMAGE_ENCODE_FAILED'));
    }, 'image/jpeg', quality);
  });
}

async function compressFindMeImage(file) {
  if (!file || !String(file.type || '').startsWith('image/')) return file;
  // Small files do not need another lossy pass; large originals are always decoded
  // and reduced before they enter the face-matching request.
  if (file.size <= FIND_ME_TARGET_BYTES) return file;

  const image = await loadFindMeImage(file);
  const sourceWidth = Number(image.width || image.naturalWidth || 0);
  const sourceHeight = Number(image.height || image.naturalHeight || 0);
  if (!sourceWidth || !sourceHeight) throw new Error('FIND_ME_IMAGE_DIMENSIONS_MISSING');

  let best = null;
  // 先尽量保留 1600px 的识别细节；复杂照片再逐级缩小，确保不会把
  // 1MB 上限交给服务端碰运气。质量序列从高到低，命中后立即停止。
  const maxSides = [FIND_ME_MAX_SIDE, 1400, 1200, 1000, 800, 640];
  const qualities = [0.92, 0.86, 0.80, 0.74, 0.68, 0.62, 0.56, 0.50, 0.44, 0.38, 0.32, 0.26, 0.20, 0.15];
  for (const maxSide of maxSides) {
    const scale = Math.min(1, maxSide / Math.max(sourceWidth, sourceHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sourceWidth * scale));
    canvas.height = Math.max(1, Math.round(sourceHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('FIND_ME_CANVAS_UNAVAILABLE');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    for (const quality of qualities) {
      const blob = await canvasToJpegBlob(canvas, quality);
      if (!best || blob.size < best.size) best = blob;
      if (blob.size <= FIND_ME_TARGET_BYTES) break;
    }
    if (best && best.size <= FIND_ME_TARGET_BYTES) break;
  }
  if (typeof image.close === 'function') image.close();

  // 640px JPEG 通常足以保证人脸检索；如果极端浏览器仍无法压到上限，
  // 回退原图让服务端返回明确错误，也不上传一个“看似压缩但仍超限”的文件。
  if (!best || best.size > FIND_ME_TARGET_BYTES || best.size >= file.size) return file;
  try {
    return new File([best], 'find-me.jpg', { type: 'image/jpeg', lastModified: Date.now() });
  } catch (e) {
    return best;
  }
}

export default function FindMeModal({ visible, mode, projectId, shareCode, onClose, onPickPhoto }) {
  const [file, setFile] = React.useState(null);
  const [previewFile, setPreviewFile] = React.useState(null);
  const [preview, setPreview] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [compressing, setCompressing] = React.useState(false);
  const [compressionNotice, setCompressionNotice] = React.useState('');
  const [result, setResult] = React.useState(null); // {matches, scannedFaces}
  const [errText, setErrText] = React.useState('');
  const [cameraOpen, setCameraOpen] = React.useState(false);
  const [cameraStarting, setCameraStarting] = React.useState(false);
  const [cameraReady, setCameraReady] = React.useState(false);
  const cameraRef = React.useRef(null);
  const pickerRef = React.useRef(null);
  const videoRef = React.useRef(null);
  const streamRef = React.useRef(null);
  const cameraRequestRef = React.useRef(0);
  const compressionSeqRef = React.useRef(0);
  const searchRef = React.useRef(null);
  const cancelSearch = React.useCallback(() => {
    searchRef.current?.abort();
    searchRef.current = null;
  }, []);

  React.useEffect(() => {
    const url = previewFile ? URL.createObjectURL(previewFile) : '';
    setPreview(url);
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [previewFile]);

  const releaseCamera = React.useCallback(() => {
    cameraRequestRef.current += 1;
    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.srcObject = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  }, []);

  const closeCamera = React.useCallback(() => {
    releaseCamera();
    setCameraOpen(false);
    setCameraStarting(false);
    setCameraReady(false);
  }, [releaseCamera]);

  React.useEffect(() => {
    setCameraOpen(false); setCameraStarting(false); setCameraReady(false);
    setFile(null); setPreviewFile(null); setResult(null); setErrText('');
    setBusy(false); setCompressing(false); setCompressionNotice('');
    return () => {
      releaseCamera();
      cancelSearch();
      compressionSeqRef.current += 1;
    };
  }, [visible, mode, projectId, shareCode, releaseCamera, cancelSearch]);

  React.useEffect(() => {
    if (!cameraOpen || !videoRef.current || !streamRef.current) return undefined;
    const video = videoRef.current;
    video.srcObject = streamRef.current;
    video.play().catch(() => {
      if (videoRef.current !== video || !streamRef.current) return;
      closeCamera();
      setErrText('无法启动摄像头预览，请检查浏览器的摄像头权限。');
    });
    return () => {
      video.pause();
      video.srcObject = null;
    };
  }, [cameraOpen, closeCamera]);

  const startCamera = async () => {
    if (shouldUseNativeCameraPicker()) {
      cameraRef.current?.click();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setErrText('当前内网页面无法直接调用摄像头，请从相册选择照片。');
      return;
    }
    closeCamera();
    const requestId = ++cameraRequestRef.current;
    setErrText('');
    setCameraStarting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } },
      });
      if (requestId !== cameraRequestRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      setCameraOpen(true);
    } catch (error) {
      if (requestId !== cameraRequestRef.current) return;
      const name = error?.name || '';
      setErrText(name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError'
        ? '摄像头权限被拒绝，请在浏览器地址栏允许访问，或从相册选择照片。'
        : name === 'NotFoundError' || name === 'DevicesNotFoundError'
          ? '没有检测到可用摄像头，请从相册选择照片。'
          : '摄像头启动失败，请检查是否被其他应用占用，或从相册选择照片。');
    } finally {
      if (requestId === cameraRequestRef.current) setCameraStarting(false);
    }
  };

  const captureCamera = async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const requestId = cameraRequestRef.current;
    setCameraReady(false);
    try {
      const scale = Math.min(1, FIND_ME_MAX_SIDE / Math.max(video.videoWidth, video.videoHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('CAMERA_CANVAS_UNAVAILABLE');
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const blob = await canvasToJpegBlob(canvas, 0.9);
      if (requestId !== cameraRequestRef.current) return;
      const snapshot = new File([blob], 'find-me-camera.jpg', { type: 'image/jpeg', lastModified: Date.now() });
      closeCamera();
      await onFile(snapshot);
    } catch (error) {
      if (requestId !== cameraRequestRef.current) return;
      setCameraReady(true);
      setErrText('拍摄失败，请重试或从相册选择照片。');
    }
  };

  const onFile = async (f) => {
    if (!f) return;
    closeCamera();
    cancelSearch(); setBusy(false);
    const sequence = compressionSeqRef.current + 1;
    compressionSeqRef.current = sequence;
    setResult(null); setErrText('');
    setFile(null);
    setCompressing(true);
    setCompressionNotice('正在压缩照片…');
    setPreviewFile(f);
    try {
      const uploadFile = await compressFindMeImage(f);
      if (compressionSeqRef.current !== sequence) return;
      setFile(uploadFile);
      setCompressionNotice(uploadFile === f ? '' : `已压缩至 ${(uploadFile.size / 1024 / 1024).toFixed(1)}MB`);
      if (uploadFile !== f) setPreviewFile(uploadFile);
    } catch (e) {
      if (compressionSeqRef.current !== sequence) return;
      // HEIC and a few browser-specific formats may not be canvas-decodable;
      // retain the server-side fallback instead of blocking the user completely.
      setFile(f);
      setCompressionNotice('浏览器无法压缩，将尝试原图上传');
    } finally {
      if (compressionSeqRef.current === sequence) setCompressing(false);
    }
  };

  const submit = async () => {
    if (!file || searchRef.current || compressing) return;
    const controller = new AbortController();
    searchRef.current = controller;
    setBusy(true); setErrText(''); setResult(null);
    try {
      // 多部分上传收口到 services（request() 只处理 JSON）；内网媒体地址仍需本地改写
      const resp = await searchByFace(file, { projectId, shareCode: mode === 'share' ? shareCode : undefined, signal: controller.signal });
      if (controller.signal.aborted) return;
      const data = rewriteMediaUrlsDeep(resp.data || {});
      if (!resp.ok) {
        if (data.error === 'MULTIPLE_FACES') setErrText(`检测到 ${data.count || '多'} 张人脸，请上传或拍摄单人照`);
        else setErrText(ERR_TEXT[data.error] || `匹配失败（${data.error || resp.status}），请重试`);
        return;
      }
      setResult(data);
      if (!data.matches || !data.matches.length) setErrText('');
    } catch (e) {
      if (!controller.signal.aborted) setErrText('网络错误，请重试');
    } finally {
      if (searchRef.current === controller) {
        searchRef.current = null;
        setBusy(false);
      }
    }
  };

  const matches = (result && result.matches) || [];
  const totalMatches = result?.totalMatches ?? matches.length;

  return (
    <Modal
      visible={visible}
      title="拍照找我"
      onCancel={onClose}
      footer={cameraOpen ? <>
        <Button type="tertiary" onClick={closeCamera}>取消拍摄</Button>
        <Button type="primary" icon={<Camera />} disabled={!cameraReady} onClick={captureCamera}>拍摄照片</Button>
      </> : <>
        <Button icon={<Camera />} loading={cameraStarting} onClick={startCamera}>拍照</Button>
        <Button icon={<Images />} onClick={() => pickerRef.current?.click()}>从相册选择</Button>
        <Button type="primary" loading={busy || compressing} disabled={!file} onClick={submit}>开始找我</Button>
      </>}
      width={560}
    >
      <div className="findme-body">
        {/* 选图区 */}
        <div className="findme-pick">
          <div className={`findme-preview${cameraOpen ? ' is-camera' : ''}`}
            onClick={cameraOpen ? undefined : () => pickerRef.current?.click()}>
            {cameraOpen ? (
              <video ref={videoRef} autoPlay muted playsInline aria-label="摄像头实时预览"
                onLoadedMetadata={(event) => setCameraReady(Boolean(event.currentTarget.videoWidth && event.currentTarget.videoHeight))} />
            ) : preview ? (
              <img src={preview} alt="待匹配照片" />
            ) : (
              <div className="findme-preview-empty">
                <IconFaceScan className="findme-preview-icon" aria-hidden="true" />
                <span>{cameraStarting ? '正在打开摄像头…' : <>上传或拍摄一张<b>单人</b>照片</>}</span>
              </div>
            )}
          </div>
          {/* 移动端使用系统相机；桌面端使用 getUserMedia 实时取景。 */}
          <input ref={cameraRef} type="file" accept="image/*" capture="user" style={{ display: 'none' }} onChange={(e) => { onFile(e.target.files && e.target.files[0]); e.target.value = ''; }} />
          <input ref={pickerRef} type="file" accept="image/*,.heic,.heif" style={{ display: 'none' }} onChange={(e) => { onFile(e.target.files && e.target.files[0]); e.target.value = ''; }} />
          {compressionNotice ? <span className="findme-note" role="status">{compressionNotice}</span> : null}
          <span className="findme-note">MaMage 不保存自拍；模型平台可能留存调用记录。<a href="/privacy" target="_blank" rel="noopener noreferrer">隐私说明</a></span>
        </div>

        {busy && <span className="findme-note" role="status">正在匹配照片</span>}
        {errText ? <div className="findme-error" role="alert">{errText}</div> : null}

        {result && !errText ? (
          matches.length ? (
            <>
              <div className="findme-result-head">
                {result.person?.name ? `找到匹配的人物档案，你可能是「${result.person.name}」。` : ''}
                {`找到 ${totalMatches} 张可能有你的照片${result.truncated ? `，先展示前 ${matches.length} 张` : ''}：`}
              </div>
              <div className="findme-grid">
                {matches.map((m) => (
                  <button
                    key={m.photoId}
                    type="button"
                    className="findme-cell"
                    title={m.title || `照片 #${m.photoId}`}
                    onClick={() => onPickPhoto && onPickPhoto(m, matches)}
                  >
                    <img src={m.thumbUrl || m.url} alt={m.title || `photo-${m.photoId}`} loading="lazy" />
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="findme-empty">{result.ambiguous
              ? '这张照片暂时无法可靠区分人物，请换一张更清晰的正脸照。'
              : `没有找到与这张脸相似的照片（共比对 ${result.scannedFaces} 张脸）。可以换一张更清晰的正脸照再试。`}</div>
          )
        ) : null}
      </div>
    </Modal>
  );
}
