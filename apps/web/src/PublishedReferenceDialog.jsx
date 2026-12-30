import React from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight, Copy, Search, Trash2 } from 'lucide-react';
import { Button, Modal, Toast } from './ui';
import { request } from './services/request';
import { getToken, subscribeSessionChange, tabWorkspaceHeaders } from './services/sessionToken';
import { makePublishedWechatDraft } from './utils/publicationClips';
import { checkPublication, publishedDraft, publishedLink, publishedName, publishedPaste, publishedPlatforms } from './utils/publishedText';
import { MEDIA_STUDIO_PLATFORMS } from './utils/mediaPlatforms';
import { videoPublicationPlatforms } from './utils/videoPublicationPlatforms.mjs';
import { copyText } from './utils/clipboard';
import './PublishedReference.css';

const endpoint = '/api/ai/news/publications';
const initialFilter = { page: 1, q: '', platform: '' };
const blank = { platform: 'wechat_article', title: '', publishedOn: '', url: '', body: '' };

function publicationError(error, fallback) {
  // Workspace and permission middleware can return only an internal error code.
  if (error.status === 403 && !error.details?.message) return '当前账号无权读取此工作空间的已发稿';
  return error.message || fallback;
}

function PlatformSelect({ value, onChange, search = false }) {
  return <select value={value} aria-label={search ? '筛选发布平台' : undefined} onChange={event => onChange(event.target.value)}>
    {search && <option value="">全部平台</option>}
    {publishedPlatforms.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
  </select>;
}

function PublicationList({ active, filter, onFilter, headers, onRead, onPaste, onCurrent, onBrowseReports, busy }) {
  const [query, setQuery] = React.useState(filter.q);
  const [state, setState] = React.useState(null);
  const page = state?.filter === filter ? state : null;
  const link = publishedPaste(query.trim(), filter.platform);
  const term = link.url || query.trim();
  const search = (platform = filter.platform) => {
    if (!link.url && /https?:\/\//i.test(term)) {
      Toast.warning('请换用公开原文链接，或搜索标题');
      return;
    }
    onFilter({ q: term, platform, page: 1 });
  };
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    request(endpoint, { headers, signal, data: filter, cache: 'no-store' }).then(result => {
      if (!signal.aborted) setState({ filter, items: result.items, hasMore: result.hasMore });
    }).catch(error => {
      if (!signal.aborted) setState({ filter, error: publicationError(error, '暂时无法读取已发稿') });
    });
    return () => controller.abort();
  }, [headers, filter]);

  // Going back from a temporary draft restores even an unsubmitted search.
  // Closing, saving, or opening a stored article discards this list.
  if (!active) return null;
  return <>
    <form className="pr-search" onSubmit={event => {event.preventDefault(); search();}}>
      <PlatformSelect search value={filter.platform} onChange={search} />
      <input type="search" value={query} aria-label="搜索已发稿" maxLength={2048} placeholder="标题、正文或链接"
        onChange={event => setQuery(event.target.value)} />
      <Button htmlType="submit" size="small" aria-label="搜索已发稿" disabled={busy}><Search size={16} /></Button>
    </form>
    <div className="pr-sources">
      <Button size="small" type={!page?.items?.length ? 'primary' : 'default'} disabled={busy} onClick={() => onPaste(link)}>粘贴原稿</Button>
      {onBrowseReports && <Button size="small" disabled={busy} onClick={() => onBrowseReports(
        !link.url && /https?:\/\//i.test(term) ? '' : term)}>从活动报道选</Button>}
      {onCurrent && <Button size="small" disabled={busy} onClick={onCurrent}>收录本稿</Button>}
    </div>
    {!page ? <p role="status">正在读取已发稿…</p> : page.error
      ? <div className="pr-empty" role="alert">{page.error}<Button theme="borderless" onClick={() => search()}>重试</Button></div>
      : !page.items.length ? <div className="pr-empty" role="status">
        <strong>{filter.q || filter.platform ? '没有找到相符的已发稿' : '这里还没有收录的稿件'}</strong>
        <span>{onBrowseReports && filter.q && publishedLink(filter.q).url
          ? '可以按链接查找活动报道，或粘贴原文。' : '粘贴其他平台的成稿就能参考。'}</span>
      </div>
      : <ul className="pr-list">{page.items.map(item => <li key={item.id}>
        <button type="button" disabled={busy} onClick={() => onRead(item)}>
          <div className="pr-description">
            <span className="pr-meta">{publishedName(item.platform)}{item.publishedOn && ' · ' + item.publishedOn}</span>
            <strong>{item.title}</strong>
            <span className="pr-summary">{item.excerpt}</span>
          </div>
          <ChevronRight size={17} aria-hidden />
        </button>
      </li>)}</ul>}
    {(filter.page > 1 || page?.hasMore) && <div className="pr-pagination">
      <Button size="small" disabled={busy || filter.page <= 1} onClick={() => onFilter({ ...filter, page: filter.page - 1 })}>上一页</Button>
      <span>第 {filter.page} 页</span>
      <Button size="small" disabled={busy || !page?.hasMore} onClick={() => onFilter({ ...filter, page: filter.page + 1 })}>下一页</Button>
    </div>}
  </>;
}

function PublicationForm({ draft, onChange, current, onPreview, saveLabel, lookupUrl, busy }) {
  const patch = fields => onChange({ ...draft, ...fields });
  const normalizeLink = value => {
    const link = publishedPaste(value, draft.platform, { keepPlatform: current || draft.chosenPlatform });
    if (link.url) patch({ url: link.url, ...(link.platform && { platform: link.platform }),
      ...(link.text && !draft.body && { body: link.text }) });
  };
  const platform = <label>{current ? '发布平台' : '来源平台'}
    <PlatformSelect value={draft.platform} onChange={platform => patch({ platform, chosenPlatform: true })} /></label>;
  const body = draft.body.trim();
  return <div className="pr-form" inert={busy}>
    {current ? <p>请核对平台上最终发布的内容。这里的修改不会改动编辑中的稿件。</p>
      : <div className="pr-wide pr-paste-row">
        {platform}
        {!lookupUrl && body.includes('\n') && <Button size="small" onClick={() => onPreview(false)}>选段</Button>}
      </div>}
    <label className="pr-wide">已发正文<textarea rows={current ? 6 : 9} value={draft.body} placeholder={current ? '粘贴已发表的正文' : '粘贴已发表的正文或原文链接'}
      onChange={event => patch({ body: event.target.value })} /></label>
    <small className="pr-meta pr-wide">{draft.body.length} / 20000 字</small>
    {!current && <div className="pr-wide pr-paste-row">
      <Button size="small" theme="borderless" aria-expanded={!!draft.details} onClick={() => patch({ details: !draft.details })}>
        <ChevronRight size={14} aria-hidden />标题、链接、日期（选填）
      </Button>
      <Button size="small" theme="borderless" disabled={!body || !!lookupUrl} onClick={() => onPreview(true)}>{saveLabel}</Button>
    </div>}
    {(current || draft.details) && <>
      <label className="pr-wide">原稿标题<input value={draft.title} maxLength={160} placeholder="留空时取正文开头"
        onChange={event => patch({ title: event.target.value })} /></label>
      <label className="pr-wide">原文链接（可选）
        <input type="url" placeholder="粘贴原文链接或分享文案" maxLength={8192} value={draft.url}
          onChange={event => patch({ url: event.target.value })}
          onPaste={event => {
            const value = event.clipboardData.getData('text/plain');
            if (!publishedLink(value).url) return;
            event.preventDefault();
            normalizeLink(value);
          }} onBlur={event => normalizeLink(event.target.value)} /></label>
      {current && platform}
      <label className={current ? undefined : 'pr-wide'}>发布日期（可选）<input type="date" value={draft.publishedOn}
        onChange={event => patch({ publishedOn: event.target.value })} /></label>
    </>}
  </div>;
}

function SourceHeading({ item, omitTitle = false, destination }) {
  return <div className="pr-description">
    <span className="pr-meta">{publishedName(item.platform)}{destination && ' → ' + destination}
      {item.publishedOn && ' · 发布于 ' + item.publishedOn}
      {item.url && <a href={item.url} target="_blank" rel="noopener noreferrer">查看原文 <ArrowUpRight size={14} /></a>}
    </span>
    {!omitTitle && <strong>{item.title}</strong>}
  </div>;
}

function PublicationBody({ item, parts, selected, onSelect, busy, destination, onTransfer, children }) {
  const [more, setMore] = React.useState(false);
  return <>
    <SourceHeading item={item} omitTitle={parts[0]?.startsWith(item.title)} destination={destination} />
    <div className="pr-selection">
      {parts.length > 1 && <span role="status">{!selected ? '默认全文，也可勾选段落' : selected.size ? '已选 ' + selected.size + ' 段' : '请选择段落或恢复全文'}</span>}
      {selected && <Button size="small" theme="borderless" disabled={busy} onClick={() => onSelect(null)}>恢复全文</Button>}
      <div className="pr-actions">
        {onTransfer && <Button size="small" theme="borderless" disabled={busy || selected?.size === 0}
          onClick={onTransfer}>用到其他平台<ChevronRight size={14} aria-hidden /></Button>}
        <Button size="small" theme="borderless" aria-expanded={more} onClick={() => setMore(!more)}>更多<ChevronRight size={14} aria-hidden /></Button>
      </div>
    </div>
    {more && <div className="pr-actions">{children}</div>}
    <div className="pr-body" role="group" aria-label="原文段落">{parts.map((text, index) =>
      parts.length === 1 ? <p key={index}>{text}</p> : <label key={index}>
        <input type="checkbox" disabled={busy} checked={!!selected?.has(index)} onChange={event => {
          const next = new Set(selected);
          if (event.target.checked) next.add(index); else next.delete(index);
          onSelect(next);
        }} />
        <span>{text}</span>
      </label>)}</div>
  </>;
}

const videoName = key => key === 'xiaohongshu' ? '小红书视频' : videoPublicationPlatforms[key];

function PublicationDestinations({ item, handoff, selected, onClose }) {
  const open = (destination, video) => {
    if (handoff.open(destination, item.id, video, selected ? [...selected] : undefined)) onClose();
  };
  return <>
    <SourceHeading item={item} />
    <h3>用这篇写其他平台</h3>
    <p className="pr-meta">{selected ? `已选 ${selected.size} 段，到目标平台确认取用。` : '到目标平台选段，已有稿件会保留。'}</p>
    <div className="pr-destinations">
      {MEDIA_STUDIO_PLATFORMS.filter(entry => entry.key !== handoff.destination.key ||
        (entry.editor === 'video' && handoff.videoPlatform)).map(entry =>
        entry.editor === 'video' ? Object.keys(videoPublicationPlatforms).filter(key => key !== handoff.videoPlatform).map(key =>
          <Button key={'video-' + key} onClick={() => open(entry, key)}>{videoName(key)}</Button>)
          : <Button key={entry.key} onClick={() => open(entry)}>{entry.name}</Button>)}
    </div>
  </>;
}

// Do not create a new WeChat draft or touch the current layout until the editor confirms.
export function IncomingWechatPublication({ handoff, workspaceId, onClose, openArticle }) {
  const [headers] = React.useState(() => tabWorkspaceHeaders(getToken()));
  React.useLayoutEffect(() => subscribeSessionChange(onClose), [onClose]);
  if (headers?.['x-mamage-unit-id'] !== String(workspaceId ?? 'legacy')) return null;
  return <PublishedReferenceDialog headers={headers} initialId={handoff.id} handoff={handoff} onClose={onClose}
    onMaterial={source => openArticle(makePublishedWechatDraft(source))} />;
}

export default function PublishedReferenceDialog({ headers, current, onClose, onMaterial, onStyle, onAppend, handoff, initialId,
  appendLabel, onBrowseReports }) {
  const [filter, setFilter] = React.useState(initialFilter);
  const [view, setView] = React.useState(initialId ? 'fetch' : 'library');
  const [draft, setDraft] = React.useState(null);
  const drafts = React.useRef({});
  const [item, setItem] = React.useState(null);
  const [selected, setSelected] = React.useState(null);
  const [error, setError] = React.useState('');
  const [duplicate, setDuplicate] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const flight = React.useRef(null);
  const actions = React.useRef(null);
  React.useLayoutEffect(() => { actions.current = { onMaterial, onStyle, onAppend }; });
  const bodyRef = React.useRef(null);
  const group = headers['x-mamage-unit-id'] !== 'legacy';
  const scopeLabel = group ? '当前工作空间的编辑' : '当前账号';
  const writing = view === 'paste' || view === 'current';
  const changing = view === 'save' || view === 'remove';
  const link = view === 'paste' && publishedPaste(draft.body.trim() || (draft.details ? draft.url : ''),
    draft.platform, { keepPlatform: draft.chosenPlatform });
  const lookupUrl = link && !link.text ? link.url : '';
  const parts = React.useMemo(() => item?.body.split(/\r?\n/).map(line => line.trim()).filter(Boolean) || [], [item]);
  const canTake = !busy && (view === 'paste' ? !!draft.body.trim() : selected?.size !== 0);
  const validSession = () => headers === tabWorkspaceHeaders(getToken());
  const go = next => {setError(''); setDuplicate(null); setView(next);};
  // Keep the original source key even if the editor changes the URL or platform.
  const editDraft = (sourceKey, value) => {
    setDraft(drafts.current[sourceKey] || { ...blank, ...value, sourceKey });
    go(value.fromCurrent ? 'current' : 'paste');
  };
  const reset = () => {
    setDraft(null);
    setItem(null);
    setSelected(null);
    go('library');
  };
  React.useLayoutEffect(() => {
    const node = bodyRef.current;
    node.parentElement.scrollTop = 0;
    node.focus({ preventScroll: true });
  }, [view, filter]);
  React.useLayoutEffect(() => () => flight.current?.abort(), []);

  async function run(task) {
    if (flight.current) return;
    if (!validSession()) { onClose(); return; }
    const controller = new AbortController();
    flight.current = controller;
    setBusy(true);
    setError('');
    const call = async (path, params) => {
      const result = await request(endpoint + path, { ...params, signal: controller.signal, headers, cache: 'no-store' });
      if (controller.signal.aborted || !validSession()) throw Error('工作空间已变化，请重新选择');
      return result;
    };
    try {
      await task(call);
    } catch (failure) {
      if (!controller.signal.aborted) setError(publicationError(failure, '操作没有完成，请重试'));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      flight.current = null;
    }
  }

  const showSource = React.useCallback((source, next = 'review', paragraphs) => {
    const { platform, title, body, publishedOn, url } = source;
    const { error, value } = checkPublication({ platform, title, body, publishedOn, url });
    if (error) {setError(error); return;}
    setError('');
    setDuplicate(null);
    setSelected(paragraphs?.length ? new Set(paragraphs) : null);
    setItem({ ...source, ...value });
    setView(next);
  }, []);

  React.useEffect(() => {
    if (!initialId || view !== 'fetch') return;
    const controller = new AbortController();
    const { signal } = controller;
    request(endpoint + '/' + initialId, { headers, signal, cache: 'no-store' }).then(source => {
      if (signal.aborted) return;
      if (source.id !== initialId || headers !== tabWorkspaceHeaders(getToken())) throw Error('当前工作空间无法读取该稿件');
      showSource(source, 'review', handoff?.paragraphs);
    }).catch(failure => {
      if (!signal.aborted) setError(publicationError(failure, '未能读取已发稿，请从列表重新选取'));
    });
    return () => controller.abort();
  }, [initialId, view, headers, showSource, handoff?.paragraphs]);

  // Only an explicit lookup sends the public URL. Never take the list excerpt or share prompt as copy.
  const lookup = () => run(async call => {
    const matches = url => {
      try { return new URL(url).href === new URL(lookupUrl).href; } catch { return false; }
    };
    if (draft.url && draft.body.trim() && !matches(draft.url)) {
      setDraft({ ...draft, details: true });
      throw Error('正文和原文链接不同，请保留一个链接');
    }
    const { items, hasMore } = await call('', { data: { ...initialFilter, q: lookupUrl } });
    if (!Array.isArray(items)) throw Error('暂时无法读取已发稿');
    if (!items.length && !hasMore) {
      setDraft({ ...draft, body: '', url: lookupUrl, platform: link.platform, details: true });
      setError('未找到对应的已发稿。已保留原文链接，请粘贴正文。');
      return;
    }
    const [row] = items;
    if (hasMore || items.length !== 1 || !Number.isSafeInteger(row?.id) || row.id < 1 || !matches(row.url)) {
      throw Error('无法确认对应的已发稿，请从列表选取');
    }
    const source = await call('/' + row.id);
    if (source?.id !== row.id || !matches(source.url)) throw Error('原文有变化，请从列表重新选取');
    showSource(source);
  });

  const takeText = action => run(async call => {
    const source = view === 'paste' ? readDraft() : item;
    if (!source) return;
    if (source.id) {
      // The creator may have removed it while the editor was reading.
      const latest = await call('/' + source.id);
      if (['id', 'body', 'title', 'platform', 'publishedOn', 'url'].some(key => latest[key] !== source[key])) {
        throw Error('原文有变化，请从列表重新选取');
      }
    }
    // The target may have received a server draft during the verification request.
    const apply = typeof action === 'function' ? action : actions.current[action];
    const selection = view === 'review' && selected;
    // Checking every paragraph must preserve the same line breaks as taking the full text.
    const picked = selection && parts.filter((_, i) => selection.has(i));
    const text = picked && picked.length !== parts.length ? picked.join('\n\n') : source.body;
    if (!apply || !text) throw Error('请重新选择要取用的段落');
    // A suggested title can be the beginning of a paragraph the editor excluded.
    const omitTitle = Boolean(selection && !selection.has(0) && parts[0].startsWith(source.title));
    const result = apply({ ...source, platformName: publishedName(source.platform), body: text, omitTitle });
    if (typeof result === 'string') setError(result);
    else if (result !== false) onClose();
  });

  function readDraft() {
    const body = draft.body.trim();
    const source = { platform: draft.platform, body, title: draft.title.trim() || body.match(/^.{0,38}/u)[0],
      publishedOn: draft.publishedOn, url: draft.url.trim() };
    const { value, error } = checkPublication(source);
    if (error) setError(error);
    return value;
  }

  function preview(save) {
    const value = readDraft();
    if (!value) return;
    setItem(value);
    setSelected(null);
    go(save ? 'save' : 'review');
  }

  function confirm() {
    void run(async call => {
      if (view === 'save') {
        let saved;
        try {
          saved = await call('', { method: 'POST', data: item });
        } catch (failure) {
          const id = failure.details?.existingId;
          if (failure.status !== 409 || !Number.isSafeInteger(id) || id < 1) throw failure;
          setDuplicate(id);
          return;
        }
        setFilter(initialFilter);
        delete drafts.current[draft.sourceKey];
        setDraft(null);
        showSource(saved, handoff ? 'saved' : 'review');
        if (!handoff) Toast.success('已收录，其他平台可从「参考已发稿」选取');
      } else {
        await call('/' + item.id, { method: 'DELETE' });
        setFilter(initialFilter);
        reset();
        Toast.success('已移出已发稿库');
      }
    });
  }

  const back = () => {
    if (view === 'remove' || view === 'destinations') go('review');
    else if (draft && !writing) go(draft.fromCurrent ? 'current' : 'paste');
    else {
      if (writing) drafts.current[draft.sourceKey] = draft;
      reset();
    }
  };
  const saveLabel = group ? '收录到工作空间' : '收录到个人库';
  const title = ({ library: '参考已发稿', paste: '粘贴原稿', current: '核对已发版本', review: '取用已发稿', fetch: '取用已发稿',
    saved: group ? '已收录到工作空间' : '已收录到个人库',
    destinations: '选择目标平台',
    save: duplicate ? '已有收录版本' : '确认已发表并收录？', remove: '移出已发稿库？' })[view];

  return <Modal visible lockBackground className="published-reference" title={title} width={640} zIndex={10050}
    maskClosable={view === 'library'} closable={!busy || !changing} onCancel={onClose}
    footer={<div className="pr-footer">
      {error && <p role="alert">{error}</p>}
      {view === 'library' ? <span className="pr-meta">{group ? '工作空间共享' : '仅自己可见'} · 仅显示主动收录的版本</span>
        : view === 'saved' ? <Button theme="borderless" onClick={() => go('review')}>查看收录内容</Button>
        : <Button theme="borderless" size="small" disabled={busy} onClick={back}>
          <ArrowLeft size={15} aria-hidden />{duplicate ? '返回修改' : changing ? '取消' : '返回'}
        </Button>}
      {duplicate && <Button type="primary" loading={busy} onClick={() => run(async call => {
        try {
          showSource(await call('/' + duplicate));
        } catch (failure) {
          if (failure.status === 404) setDuplicate(null);
          throw failure;
        }
      })}>查看库中版本</Button>}
      {changing && !duplicate && <Button type={view === 'save' ? 'primary' : 'danger'} loading={busy} onClick={confirm}>
        {view === 'save' ? '确认收录' : '确认移出'}
      </Button>}
      {view === 'saved' && <Button onClick={onClose}>完成</Button>}
      {view === 'current' && <Button size="small" type="primary" onClick={() => preview(true)}>{saveLabel}</Button>}
      {lookupUrl ? <Button size="small" type="primary" loading={busy} onClick={lookup}>按链接查已发稿</Button>
      : (view === 'review' || view === 'paste') && <>
        {onStyle && <Button size="small" onClick={() => takeText('onStyle')} disabled={!canTake}>只借写法</Button>}
        {onMaterial && <Button size="small" type="primary" disabled={!canTake} onClick={() => takeText('onMaterial')}>加入写作材料</Button>}
        {onAppend && <Button size="small" type="primary" disabled={!canTake} onClick={() => takeText('onAppend')}>{appendLabel}</Button>}
      </>}
    </div>}>
    <div className="pr-content" ref={bodyRef} tabIndex={-1} aria-busy={busy}>
      {view === 'fetch' && !error && <p role="status">正在读取已发版本…</p>}
      {(view === 'saved' || view === 'destinations') &&
        <PublicationDestinations item={item} handoff={handoff} selected={selected} onClose={onClose} />}
      {(view === 'library' || draft) && <PublicationList active={view === 'library'} filter={filter} onFilter={setFilter} headers={headers} busy={busy}
        onRead={row => run(async call => showSource(await call('/' + row.id)))}
        onPaste={link => {
          const key = JSON.stringify(['paste', link.platform, link.url, link.text]);
          editDraft(key, { platform: link.platform || blank.platform, url: link.url, body: link.url ? link.text : '' });
        }}
        onCurrent={current && (() => run(async () => {
          const value = typeof current === 'function' ? await current() : publishedDraft(current.channel, current.content, current.note);
          if (!value?.body?.trim()) throw Error('当前稿还没有可收录的正文');
          editDraft(JSON.stringify(['current', value]), { ...value, fromCurrent: true });
        }))}
        onBrowseReports={onBrowseReports && (query => {onClose(); onBrowseReports(query);})} />}
      {writing && <PublicationForm draft={draft} current={view === 'current'} lookupUrl={lookupUrl} busy={busy}
        onChange={value => { setError(''); setDraft(value); }} onPreview={preview} saveLabel={saveLabel} />}
      {changing && <>
        <SourceHeading item={item} />
        {duplicate ? <p role="status">相同稿件或链接已收录。可以查看库中版本，核对后取用。</p>
        : <p>{view === 'save' ? '请确认这份文字已经发表且可以分享。' + scopeLabel + '可以查看和摘用这份文字及原文链接，后续改稿不会改动它。'
          : '仅移除这里的收录记录。平台上的原文和已经摘用的内容会保留。'}</p>}
        <div className="pr-confirm">{item.body}</div>
      </>}
      {view === 'review' && <>
        <PublicationBody item={item} parts={parts} selected={selected} onSelect={setSelected} busy={busy}
          destination={initialId && (videoName(handoff?.videoPlatform) || handoff?.destination?.name || handoff?.destination?.label)}
          onTransfer={item.id && handoff && (() => go('destinations'))}>
          <Button size="small" theme="borderless" disabled={!canTake} onClick={() => takeText(source => {
            copyText(source.body).then(() => Toast.success('已复制'), () => Toast.warning('请选中文字后手动复制'));
            return false;
          })}><Copy size={14} />{selected ? '复制选段' : '复制全文'}</Button>
          {item.canRemove && <Button theme="borderless" size="small" disabled={busy} onClick={() => go('remove')}>
            <Trash2 size={15} aria-hidden />移出已发稿库
          </Button>}
        </PublicationBody>
        {onStyle && <p className="pr-meta">同一活动可加入材料，其他活动可只借写法。</p>}
      </>}
    </div>
  </Modal>;
}
