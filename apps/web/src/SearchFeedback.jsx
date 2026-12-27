import React from 'react';
import SearchMatchText from './SearchMatchText';
import SearchVideoCover from './SearchVideoCover';
import PhotoAlbumLink from './PhotoAlbumLink';
import PhotoStationButton from './PhotoStationButton';
import { formatVideoSemanticTime } from './utils/videoTime';
import { photoThumbnailDragProps } from './utils/photoDrag';
import { Button, Empty } from './ui';
import { IconChevronRight, IconFaceScan, IconSearch, IconSimilarStack, IconSparkleAI } from './ui/icons';
import './searchFeedback.css';

const evidenceLabels = {
  transcript: '视频原话', filename: '文件名', title: '标题', tag: '标签', ocr: '图中文字', description: '画面描述',
  album: '相册', albumDescription: '相册描述', albumTag: '相册标签',
  section: '活动环节', visual: '画面核验', person: '人物档案',
};

export function SearchScopeHeading({ title, description, total }) {
  return <div className="scoped-search-heading">
    <div><strong>{title}</strong>{description && <span>{description}</span>}</div>
    {Number.isFinite(total) && <span role="status">{total} 张结果</span>}
  </div>;
}

export function SearchCriteria({ search, query, compact = false }) {
  if (!Array.isArray(search?.chips) || !search.chips.length) return null;
  if (query && !search.aiUsed && !search.visual && search.chips.length === 1 &&
      search.chips[0] === '内容：' + query.trim()) return null;
  const mode = search.visual ? '视觉核验' : search.aiUsed ? 'AI 解析' : '条件匹配';
  return <div className="app-search-insight" aria-label="智能搜索理解结果">
    {(!compact || search.visual || search.aiUsed) && (
      <span className={'app-search-insight__mode' + (search.aiUsed ? ' is-ai' : '')}><IconSparkleAI />{mode}</span>
    )}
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

export function SearchEmpty({ search, scoped = false, unconfirmed = false, reports }) {
  if (reports?.inline || unconfirmed || search?.relatedAvailable || albumAnalysisMessage(search)
    || (search?.visual && !search.visual.coverageComplete)) return null;
  if (!scoped && !reports && search?.plan?.photoTextTerm) {
    return <div className="search-feedback" role="status">
      <IconSearch aria-hidden="true" />
      <div className="search-feedback__copy">
        <strong>没有匹配的照片或视频</strong>
        <span>已查找单张素材中的“{search.plan.photoTextTerm}”。相册介绍和报道署名不作为出镜依据。</span>
      </div>
    </div>;
  }
  return <Empty className="photo-search-empty" description={<>
    <IconSearch aria-hidden="true" />
    {reports ? <>
      <strong>照片信息中没有直接匹配项</strong>
      <Button size="small" aria-haspopup={reports.count === 1 ? 'dialog' : undefined}
        onClick={event => reports.show(event.currentTarget)}>查看 {reports.count} 篇相关文章</Button>
    </> : <strong>{scoped ? '此范围内没有匹配的照片' : '没有匹配的照片'}</strong>}
  </>} />;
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
    {evidence.source === 'person' ? <span className="search-person-prefix">{label} · </span> : `${label} · `}
    <SearchMatchText text={content} term={evidence.excerpt && evidence.text} />
  </span>;
}

export function PhotoSearchResult({ photo, index, demo, previewInAlbum = false, workspaceId, onPreview, onAlbum }) {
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
  const dragProps = photoThumbnailDragProps(demo ? null : photo);
  return <article className="app-photo-search-card search-result-enter" style={{ '--search-order': index % 8 }}>
    <button type="button" className="search-preview-button" disabled={!canPreview} onClick={() => onPreview(photo)}
      {...dragProps}
      title={canPreview ? title : undefined} aria-label={previewLabel} aria-describedby={descriptionId}>
      {video ? <SearchVideoCover photo={photo} /> : photo.thumbUrl
        ? <img src={photo.thumbUrl} alt="" loading="lazy" decoding="async" draggable={false} /> : <IconSimilarStack />}
      {video && <span className="search-media-badge" aria-hidden="true">▶ 视频</span>}
    </button>
    <div className="app-photo-search-card__foot">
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
      {dragProps.draggable && <PhotoStationButton photo={photo} workspaceId={workspaceId} label={photo.title || photo.id} />}
    </div>
  </article>;
}

export function SearchSkeleton({ count = 8, square = false }) {
  return <div className={`search-skeleton${square ? ' is-square' : ''}`} aria-hidden="true">
    {Array.from({ length: count }, (_, index) => <div className="search-skeleton__tile" key={index} />)}
  </div>;
}

export default function SearchFeedback({ search = {}, loading, phase = 'idle', found = 0, displayedTotal, onRelated, onStrict, onRefresh,
  unconfirmed = false, onUnconfirmed }) {
  if (phase === 'error' && !unconfirmed) return null;
  search = search || {};
  const related = search.matchType === 'related';
  const message = related ? search.relaxedHint : search.notice;
  const visual = search.visual;
  const pending = Number(visual?.pending) > 0;
  if (loading || (pending && !visual.watchPaused && !visual.refreshFailed)) {
    return <div className="search-feedback is-searching" role="status" aria-label="检索状态">
      <span className="mamage-spin-dot" aria-hidden="true" />正在搜索…
    </div>;
  }

  if (unconfirmed) {
    return <div className="search-feedback" aria-label="检索状态">
      <div className="search-feedback__copy" role="status">
        <strong>{!found && phase === 'complete' && !visual?.unavailable ? '当前没有未确认照片' : '未确认照片'}</strong>
        {visual?.unavailable && <span>暂时无法读取核验结果</span>}
      </div>
      <Button size="small" onClick={onStrict}>返回已确认结果</Button>
    </div>;
  }

  const offer = Boolean(search.relatedAvailable && onRelated);
  const unconfirmedCount = Number(visual?.unconfirmedCount) || 0;
  const canViewUnconfirmed = unconfirmedCount > 0 && Boolean(onUnconfirmed);
  const empty = found === 0;
  const analysisMessage = phase === 'complete' && empty && albumAnalysisMessage(search);
  const showCompletedCount = phase === 'complete' && !empty && found !== displayedTotal;
  const incompleteCoverage = visual && !visual.coverageComplete;
  const emptyPanel = offer || analysisMessage || (empty && incompleteCoverage);
  const status = offer ? '没有完全匹配的照片'
    : analysisMessage ? '暂时没有匹配的照片'
    : pending ? '后台继续核验'
    : visual?.unavailable && !canViewUnconfirmed ? '视觉核验暂不可用'
    : empty && incompleteCoverage ? '没有已确认的照片'
    : related ? '相关候选'
    : showCompletedCount && !canViewUnconfirmed ? `检索完成 · 已显示 ${found} 张` : null;
  const detail = visual ? (visual.truncated ? '仅核验了部分照片' : null) : message;
  if (!status && !detail && !canViewUnconfirmed && !search.degraded && !visual?.refreshFailed) return null;
  return (
    <div className={`search-feedback${emptyPanel ? ' photo-search-empty' : ''}`} aria-label="检索状态">
      {emptyPanel && <IconSearch aria-hidden="true" />}
      <div className="search-feedback__copy" role="status">
        {status && <strong>{status}</strong>}
        {detail ? <span>{detail}</span> : null}
        {analysisMessage && <span>{analysisMessage}</span>}
        {visual?.refreshFailed ? <span>结果刷新暂时中断，后台核验仍会继续。</span> : null}
        {search.degraded ? <span>AI 解析暂不可用，已保留可识别的条件继续检索。</span> : null}
      </div>
      {offer ? <Button type="primary" size="small" onClick={onRelated}>查看人物相关照片</Button> : null}
      {canViewUnconfirmed && <Button size="small" onClick={onUnconfirmed}>查看 {unconfirmedCount} 张未确认照片</Button>}
      {analysisMessage && onRefresh && <Button size="small" onClick={onRefresh}>重新检索</Button>}
      {visual?.watchPaused && onRefresh ? <Button size="small" onClick={onRefresh}>刷新结果</Button> : null}
      {related && onStrict ? <Button size="small" onClick={onStrict}>返回严格匹配</Button> : null}
    </div>
  );
}
