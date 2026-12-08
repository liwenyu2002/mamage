import React from 'react';
import SearchMatchText from './SearchMatchText';
import PhotoAlbumLink from './PhotoAlbumLink';
import { formatVideoSemanticTime } from './utils/videoTime';
import { photoThumbnailDragProps } from './utils/photoDrag';
import { Button, Empty } from './ui';
import { IconChevronRight, IconFaceScan, IconSimilarStack, IconSparkleAI } from './ui/icons';
import './searchFeedback.css';

const evidenceLabels = {
  transcript: '视频原话', filename: '文件名', title: '标题', tag: '标签', ocr: '图中文字', description: '画面描述',
  album: '相册', section: '活动环节', visual: '画面核验', person: '人物档案',
};

export function SearchScopeHeading({ title, description, total }) {
  return <div className="scoped-search-heading">
    <div><strong>{title}</strong>{description && <span>{description}</span>}</div>
    {Number.isFinite(total) && <span role="status">{total} 张结果</span>}
  </div>;
}

export function SearchCriteria({ search }) {
  if (!Array.isArray(search?.chips) || !search.chips.length) return null;
  const mode = search.visual ? '视觉核验' : search.aiUsed ? 'AI 解析' : '条件匹配';
  return <div className="app-search-insight" aria-label="智能搜索理解结果">
    <span className={'app-search-insight__mode' + (search.aiUsed ? ' is-ai' : '')}><IconSparkleAI />{mode}</span>
    <div className="app-search-insight__chips">{search.chips.map(chip => <span key={chip}>{chip}</span>)}</div>
  </div>;
}

export { describeSearchFailure } from './services/searchFailure';

export function SearchFailure({ error, onRetry }) {
  if (!error) return null;
  return <div className="photo-search-error" role="alert"><span>{error.message}</span>
    <Button size="small" onClick={onRetry}>重试</Button>
  </div>;
}

function albumAnalysisMessage(search) {
  if (search?.scope?.type !== 'album' || search.visual || search.relatedAvailable) return null;
  const { pendingPhotos, visiblePhotos } = search.analysisProgress || {};
  if (!Number.isSafeInteger(pendingPhotos) || !Number.isSafeInteger(visiblePhotos)
    || pendingPhotos < 1 || pendingPhotos > visiblePhotos) return null;
  return `本相册可见的 ${visiblePhotos} 张照片中，有 ${pendingPhotos} 张正在等待或进行画面分析。`;
}

export function SearchEmpty({ search, scoped = false }) {
  if (search?.relatedAvailable || albumAnalysisMessage(search)) return null;
  const description = search?.visual && !search.visual.coverageComplete ? '暂未确认符合条件的照片'
    : scoped ? '此范围内没有匹配的照片' : '没有匹配的照片';
  return <Empty className="photo-search-empty" description={description} />;
}

function evidenceSource(evidence) {
  return evidence?.text && evidenceLabels[evidence.source];
}

export function SearchMatchEvidence({ evidence, className = '', id }) {
  const source = evidenceSource(evidence);
  if (!source) return null;
  const timestamp = evidence.source === 'transcript' && Number.isFinite(evidence.startSeconds) ? formatVideoSemanticTime(evidence.startSeconds) : null;
  const label = [source, timestamp, evidence.person].filter(Boolean).join(' · ');
  const content = evidence.excerpt || evidence.text;
  return <span id={id} className={`search-match-evidence ${className}`} title={label + ' · ' + content}>
    {label} · <SearchMatchText text={content} term={evidence.excerpt && evidence.text} />
  </span>;
}

export function PhotoSearchResult({ photo, index, demo, previewInAlbum = false, onPreview, onAlbum }) {
  const evidenceId = React.useId();
  const video = photo.mediaType === 'video';
  const album = photo.projectName || (photo.projectId ? `相册 #${photo.projectId}` : '来源相册未记录');
  const people = !previewInAlbum && Array.isArray(photo.faceNames) ? photo.faceNames : [];
  const caption = previewInAlbum ? photo.timelineSectionName || photo.photographerName || (video ? '视频' : '照片')
    : photo.photographerName && `摄影师：${photo.photographerName}`;
  const matched = evidenceSource(photo.matchEvidence);
  const descriptionId = matched || caption ? evidenceId : undefined;
  const canPreview = previewInAlbum ? photo.projectId : photo.thumbUrl || photo.url || photo.playbackUrl;
  const title = video ? '点击预览视频' : '点击预览大图';
  const previewLabel = previewInAlbum ? `打开${video ? '视频' : '照片'} ${photo.title || photo.id}`
    : `${title} · ${photo.title || photo.projectName || photo.id}`;
  return <article className="app-photo-search-card search-result-enter" style={{ '--search-order': index % 8 }}>
    <button type="button" className="search-preview-button" disabled={!canPreview} onClick={() => onPreview(photo)}
      {...photoThumbnailDragProps(demo ? null : photo)}
      title={canPreview ? title : undefined} aria-label={previewLabel} aria-describedby={descriptionId}>
      {photo.thumbUrl ? <img src={photo.thumbUrl} alt="" loading="lazy" decoding="async" draggable={false} /> : !video && <IconSimilarStack />}
      {video && <span className="search-media-badge" aria-hidden="true">▶ 视频</span>}
    </button>
    <PhotoAlbumLink projectId={photo.projectId} photoId={photo.id} demo={demo} onNavigate={onAlbum}
      className="app-photo-search-card__meta" aria-label={`在${album}中定位${photo.title || '照片 ' + photo.id}`}
      aria-describedby={descriptionId}>
      <strong className="app-photo-search-card__album">{album}{Boolean(photo.projectId) && <IconChevronRight aria-hidden="true" />}</strong>
      {matched ? <SearchMatchEvidence evidence={photo.matchEvidence} id={evidenceId} />
        : caption && <span id={evidenceId} className="search-result-caption">{caption}</span>}
      {people.length > 0 && <span className="app-photo-search-card__people" title={people.join('、')}>
        <IconFaceScan />{people.slice(0, 3).join('、')}{people.length > 3 && ` 等 ${people.length} 人`}
      </span>}
    </PhotoAlbumLink>
  </article>;
}

export function SearchSkeleton({ count = 8, square = false }) {
  return <div className={`search-skeleton${square ? ' is-square' : ''}`} aria-hidden="true">
    {Array.from({ length: count }, (_, index) => <div className="search-skeleton__tile" key={index} />)}
  </div>;
}

export default function SearchFeedback({ search = {}, loading, phase = 'idle', found = 0, displayedTotal, onRelated, onStrict, onRefresh }) {
  search = search || {};
  const related = search.matchType === 'related';
  const message = related ? search.relaxedHint : search.notice;
  const offer = !loading && search.relatedAvailable && onRelated;
  const analysisMessage = !loading && phase === 'complete' && found === 0 && albumAnalysisMessage(search);
  const showCompletedCount = phase === 'complete' && found !== displayedTotal;
  const visual = search.visual;
  const pending = Number(visual?.pending) > 0;
  const status = pending ? `${visual.watchPaused ? '后台继续核验' : '正在核验目标人物'} · 已确认 ${found} 张`
    : visual?.unavailable ? '视觉核验暂不可用'
    : visual && !visual.coverageComplete ? `已确认 ${found} 张 · 部分照片暂不能判断`
    : loading ? (phase === 'understanding' ? '正在理解检索条件'
    : phase === 'verifying' ? '正在核验衣着与动作'
    : phase === 'counting' ? (found ? `已显示 ${found} 张，正在核对总数` : '正在核对检索结果')
      : found ? `已找到 ${found} 张，继续检索` : phase === 'starting' ? '正在准备检索' : '正在匹配照片')
    : analysisMessage ? '暂时没有匹配的照片'
    : showCompletedCount ? `检索完成 · 已显示 ${found} 张` : null;
  if (!status && !message && !offer && !search.degraded && !related && !visual?.refreshFailed) return null;
  return (
    <div className={`search-feedback${related ? ' is-related' : ''}${loading ? ' is-searching' : ''}${phase === 'complete' && !pending ? ' is-complete' : ''}`} aria-label="检索状态" aria-busy={loading || undefined}>
      {status ? <span className="search-feedback__activity" aria-hidden="true" /> : null}
      <div className="search-feedback__copy" role="status">
        {status ? <strong key={loading ? phase : 'complete'} className="search-feedback__phase">{status}</strong> : null}
        {offer ? <strong>没有完全匹配的照片</strong> : related ? <strong>相关候选</strong> : null}
        {message ? <span>{message}</span> : null}
        {analysisMessage && <span>{analysisMessage}</span>}
        {visual?.refreshFailed ? <span>结果刷新暂时中断，后台核验仍会继续。</span> : null}
        {search.degraded ? <span>AI 解析暂不可用，已保留可识别的条件继续检索。</span> : null}
      </div>
      {offer ? <Button size="small" disabled={loading} onClick={onRelated}>查看人物相关照片</Button> : null}
      {analysisMessage && onRefresh && <Button size="small" onClick={onRefresh}>重新检索</Button>}
      {visual?.watchPaused && onRefresh ? <Button size="small" disabled={loading} onClick={onRefresh}>刷新结果</Button> : null}
      {related && onStrict ? <Button size="small" disabled={loading} onClick={onStrict}>返回严格匹配</Button> : null}
    </div>
  );
}
