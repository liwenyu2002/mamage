import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import React from 'react';
import { Button } from './ui';
import { IconSparkleAI } from './ui/icons';
import NewsSourcePhoto from './NewsSourcePhoto';
import { parsePhotoId } from './utils/photoMedia';
import { request } from './services/request';

const ORIGINS = { manual: '人工补充', album: '相册记录', photo: '照片线索' };

function AlbumInfo({ albums, photosWithoutAlbumInfo }) {
  return <section className="news-material-album-info" aria-label="相册信息">
    <h4>相册信息</h4>
    {albums.length > 0 && <ul className="news-material-album-list">
      {albums.map(({ id, title, eventDate, description, tags, timeline }) => <li key={id}>
        <div className="news-material-album-heading">
          <strong>{title}</strong>
          {eventDate && <time dateTime={eventDate}>相册日期 {eventDate}</time>}
        </div>
        {description?.trim() && <p className="news-material-album-description">{description}</p>}
        {tags.length > 0 && <p className="news-material-album-meta"><b>标签</b> {tags.join('、')}</p>}
        {timeline.length > 0 && <p className="news-material-album-meta"><b>对应环节</b> {timeline.map(section =>
          [section.name, section.time].filter(Boolean).join(' · ')).join('；')}</p>}
      </li>)}
    </ul>}
    {photosWithoutAlbumInfo > 0 && <p className="news-material-album-meta">有 {photosWithoutAlbumInfo} 张照片没有可读取的相册信息</p>}
  </section>;
}


export default function NewsMaterialReview({ input, workspaceId, disabled, children }) {
  const areaId = React.useId();
  const key = JSON.stringify([workspaceId, input]);
  const hasInput = input.selectedPhotos.length > 0 || input.interviewText || Object.keys(input.form).length > 0;
  const [state, setState] = React.useState(null);
  const flight = React.useRef(null);
  const current = state?.key === key ? state : null;
  const selected = React.useMemo(() => new Map(input.selectedPhotos.map(({ id }, index) =>
    [parsePhotoId(id), `照片 ${index + 1}`])), [input.selectedPhotos]);
  React.useEffect(() => {
    setState(previous => previous?.key === key ? previous : null);
    return () => {
      flight.current?.abort();
      flight.current = null;
    };
  }, [key]);

  const load = async () => {
    if (flight.current || !hasInput || disabled) return;
    const controller = new AbortController();
    flight.current = controller;
    setState({ key, open: Boolean(current?.open), loading: true, groups: [], albumInfo: [] });
    try {
      const result = await request('/api/ai/news/material-review', { method: 'POST', data: input, signal: controller.signal,
        headers: workspaceHeaders(workspaceId) });
      if (!controller.signal.aborted) setState({ key, open: true, groups: Array.isArray(result.groups) ? result.groups : [],
        albumInfo: Array.isArray(result.albumInfo) ? result.albumInfo : [], photosWithoutAlbumInfo: result.photosWithoutAlbumInfo || 0 });
    } catch (error) {
      if (controller.signal.aborted) return;
      setState({ key, error: error.status ? error.message : '有效信息暂时无法整理，请重试' });
    } finally {
      if (flight.current === controller) flight.current = null;
    }
  };

  const toggle = () => {
    if (current?.groups && !current.loading) setState({ ...current, open: !current.open, previewId: null });
    else void load();
  };

  return <div className="news-material-review">
    <div className="news-material-review-bar">
      <Button size="small" icon={<IconSparkleAI />} onClick={toggle} loading={current?.loading}
        disabled={disabled || !hasInput} aria-expanded={Boolean(current?.open)} aria-controls={areaId}>
        {current?.loading ? '正在整理有效信息' : current?.open ? '收起有效信息' : '查看有效信息'}
      </Button>
      {children}
    </div>
    {current?.error ? <p className="news-input-error" role="alert">{current.error}</p> : null}
    <section id={areaId} className="news-material-report" aria-label="有效信息" aria-busy={Boolean(current?.loading)} hidden={!current?.open}>
      {current?.open && <>
        <Button size="small" type="tertiary" onClick={load} disabled={disabled || current.loading}>重新核对资料</Button>
        {(current.albumInfo.length > 0 || current.photosWithoutAlbumInfo > 0) &&
          <AlbumInfo albums={current.albumInfo} photosWithoutAlbumInfo={current.photosWithoutAlbumInfo} />}
        {current.groups.length > 0 && <div className="news-material-groups">
          {current.groups.map(group => <section className="news-material-group" key={group.key} aria-label={group.title}>
            <h4>{group.title}</h4>
            <ul>{group.items.map(({ text, origin, labels, photoIds }, index) => <li key={index}>
              <span>{text}</span>
              <small title={labels.join('、')}><b data-origin={origin}>{ORIGINS[origin]}</b>
                {labels.slice(0, 2).join('、')}{labels.length > 2 ? ` 等 ${labels.length} 项` : ''}
              </small>
              {photoIds?.length > 0 && <div className="news-material-photo-links">{photoIds.map(id => {
                const photoId = parsePhotoId(id);
                const source = photoId && selected.get(photoId);
                return source && <button type="button" key={id} onClick={() => setState({ ...current, previewId: photoId })}>
                  查看{source}
                </button>;
              })}</div>}
            </li>)}</ul>
          </section>)}
        </div>}
        {!current.loading && !current.albumInfo.length && !current.groups.length &&
          <p className="news-material-report-empty" role="status">暂未找到可整理的有效信息</p>}
      </>}
    </section>
    {current?.open && current.previewId && <NewsSourcePhoto key={[workspaceId, current.previewId].join(':')} id={current.previewId}
      label={selected.get(current.previewId)} workspaceId={workspaceId}
      onClose={() => setState(previous => previous && { ...previous, previewId: null })} />}
  </div>;
}
