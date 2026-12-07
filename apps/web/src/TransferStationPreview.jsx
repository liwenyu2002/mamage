import React from 'react';
import { FolderInput } from 'lucide-react';
import { ALBUM_TRANSFER_LIMIT } from '../../server/lib/editor_shared/albumTransferBatch.mjs';
import PhotoTransferBatchSelect from './PhotoTransferBatchSelect';
import { getToken } from './services/authService';
import { getProjectById } from './services/projectService';
import { getMediaKind, getMediaThumbnail, getOriginalFilename, getPhotoId, parsePhotoId } from './utils/photoMedia';
import { Button } from './ui';

const mediaLabel = item => getMediaKind(item) === 'video' ? '视频' : '照片';
const storedName = item => getOriginalFilename(item) || item.title || item.name || '';
const searchable = value => String(value ?? '').normalize('NFKC').toLowerCase();

function useSourceFilenames(items, filtering) {
  const projectKey = filtering && getToken() ? [...new Set(items
    .filter(item => getPhotoId(item) && !getOriginalFilename(item))
    .map(item => parsePhotoId(item.projectId || item.project_id))
    .filter(Boolean))].join(',') : '';
  const completed = React.useRef(new Map());
  const [sources, setSources] = React.useState(() => new Map());

  React.useEffect(() => {
    if (!projectKey) return undefined;
    const projectIds = projectKey.split(',').map(Number).filter(id => !completed.current.has(id));
    if (!projectIds.length) return undefined;
    const controller = new AbortController();
    // Read one permission-scoped album per source, without face data or individual photo requests.
    async function load() {
      for (let start = 0; start < projectIds.length && !controller.signal.aborted; start += 4) {
        await Promise.all(projectIds.slice(start, start + 4).map(async id => {
          let names = new Map();
          try {
            const album = await getProjectById(id, { includeFaces: false, signal: controller.signal, timeoutMs: 10000 });
            names = new Map((album?.photos || []).map(photo => [getPhotoId(photo), storedName(photo)]));
          } catch {
            // Existing station metadata remains usable if a source cannot be read.
          }
          if (controller.signal.aborted) return;
          completed.current.set(id, names);
          setSources(new Map(completed.current));
        }));
      }
    }
    void load();
    return () => controller.abort();
  }, [projectKey]);

  return { sources, pending: !!projectKey && projectKey.split(',').some(id => !sources.has(Number(id))) };
}

export default function TransferStationPreview({
  items, summary, onBack, onInternalShare, onRemove, onClear, onDragStart, onDragEnd, copy, children,
}) {
  const [query, setQuery] = React.useState('');
  const searchRef = React.useRef(null);
  const listRef = React.useRef(null);
  const terms = searchable(query).trim().split(/\s+/).filter(Boolean);
  const filtering = terms.length > 0;
  const { sources, pending } = useSourceFilenames(items, filtering);
  const entries = items.map((item, index) => {
    const id = getPhotoId(item);
    const projectId = parsePhotoId(item.projectId || item.project_id);
    const filename = getOriginalFilename(item) || sources.get(projectId)?.get(id) || storedName(item);
    return { item, index, id, filename, source: item.projectTitle || item.source || '' };
  });
  const results = filtering ? entries.filter(({ source, filename }) => {
    const fields = [searchable(source), searchable(filename)];
    return terms.every(term => fields.some(field => field.includes(term)));
  }) : entries;

  const batchIds = copy?.batchIds ?? [];
  const resultIds = filtering ? new Set(results.map(result => result.id)) : null;
  const copyIds = resultIds ? batchIds.filter(id => resultIds.has(id)) : batchIds;
  const singleResult = filtering && !copyIds.length && results.length === 1 && copy?.eligibleIds.has(results[0].id);
  const changeQuery = value => {
    setQuery(value);
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  return <div className="transfer-preview-panel">
    <div className="transfer-preview-heading">
      <div>
        <strong>已存入 ({items.length})</strong>
        <div className="transfer-preview-summary">{summary}</div>
      </div>
      <div className="transfer-preview-controls">
        {onInternalShare && <button type="button" onClick={onInternalShare}>
          {filtering ? '内部分享全部' : '内部分享'}
        </button>}
        <button type="button" className="transfer-preview-clear" onClick={onClear} disabled={!items.length}>清空</button>
        <button type="button" onClick={onBack}>返回</button>
      </div>
    </div>

    {items.length > 0 && <div className="transfer-preview-filter">
      <div className="transfer-preview-search">
        <input ref={searchRef} type="search" aria-label="查找相册名或文件名" placeholder="查找相册名或文件名"
          value={query} onChange={event => changeQuery(event.target.value)} />
        {query && <button type="button" onClick={() => { changeQuery(''); searchRef.current?.focus(); }}>清除</button>}
      </div>
      {filtering && <div className="transfer-preview-summary" role="status">
        {pending ? '已显示' : '找到'} {results.length} / {items.length} 项
        {pending ? ' · 正在读取文件名' : entries.some(entry => !entry.filename) && ' · 部分文件名不可用'}
      </div>}
    </div>}

    {copy && copy.eligibleIds.size > 0 && <div className="transfer-preview-copy">
      <div className="transfer-preview-controls">
        <span className="transfer-preview-summary" aria-live="polite">
          {filtering
            ? `结果内勾选 ${copyIds.length} 张 · 结果外勾选 ${batchIds.length - copyIds.length} 张`
            : `本次已选 ${batchIds.length} 张`}
        </span>
        {!filtering && <PhotoTransferBatchSelect count={copy.eligibleIds.size} label="选择复制批次"
          onSelect={copy.selectBatch} />}
        {(!filtering || batchIds.length > 0) && <button type="button" onClick={copy.reset}>
          {batchIds.length ? '清空全部勾选' : `选择前 ${Math.min(ALBUM_TRANSFER_LIMIT, copy.eligibleIds.size)} 张`}
        </button>}
      </div>
      <Button id={copy.buttonId} type="tertiary" size="small" disabled={!singleResult && !copyIds.length}
        onClick={() => copy.onCopy(singleResult ? [results[0].id] : copyIds, filtering)} icon={<FolderInput size={15} />}>
        {singleResult ? '复制这张照片到相册' : filtering ? `复制结果中勾选的 ${copyIds.length} 张到相册` : '复制到相册'}
      </Button>
    </div>}

    {children}
    <div className="transfer-preview-list" ref={listRef}>
      {results.map(({ item, index, id, filename, source }) => {
        const thumbnail = getMediaThumbnail(item);
        const checked = copy?.chosenIds.has(id);
        return <div key={item.id || item.url} className="transfer-media-item" draggable
          onDragStart={event => onDragStart(event, item)} onDragEnd={onDragEnd} title="拖出这项素材">
          {copy?.eligibleIds.has(id) && <input type="checkbox"
            aria-label={`选择第 ${index + 1} 项用于复制`} aria-description={filename || source || undefined} checked={checked}
            disabled={!checked && batchIds.length >= ALBUM_TRANSFER_LIMIT}
            onChange={() => copy.toggleItem(id)} />}
          <div className="transfer-thumb">
            {thumbnail && <img src={thumbnail} alt="" loading="lazy" decoding="async" />}
            <span>{mediaLabel(item)}</span>
          </div>
          <div className="transfer-item-details">
            <strong>{filename || (id ? `${mediaLabel(item)} #${id}` : `未命名${mediaLabel(item)}`)}</strong>
            {source && <span className="transfer-preview-summary">{source}</span>}
            {!id && <small>缺少图库编号</small>}
            <button type="button" className="transfer-item-remove" onClick={event => {
              if (event.detail === 0) searchRef.current?.focus({ preventScroll: true });
              void onRemove(item);
            }}>移出中转站</button>
          </div>
        </div>;
      })}
      {!results.length && <div className="transfer-empty">
        {items.length ? (pending ? '暂时没有匹配的素材' : '没有匹配的素材') : <>
          <span>中转站还是空的</span>
          <span>在相册里选择照片或视频后点「存入」</span>
        </>}
      </div>}
    </div>
  </div>;
}
