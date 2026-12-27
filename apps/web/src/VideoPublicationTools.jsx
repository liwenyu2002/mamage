import React from 'react';
import { formatVideoSemanticTime as clock, seekMediaTime } from './utils/videoTime';
import { isComposingKey } from './utils/keyboard';
import { timelineItemIndex } from '../../server/lib/editor_shared/videoTimeline.mjs';
import { applyChapterReview, arrangeEvidence, appendChapters, chapterLine, editFilmingCredit,
  evidenceInPlace, existingChapterLines, filmingCredit, selectCover } from './utils/videoPublicationEdits.mjs';
import { coverDescription, coverFor, coverMatches, describeReference, evidenceLabels } from './utils/videoPublicationHandoff.mjs';

const pageSize = 12;

function useMaterials(items) {
  const [query, setQuery] = React.useState('');
  const term = query.trim().toLowerCase();
  // Evidence is rebuilt when sources refresh. Match the entire cue, including
  // its correction and both time ranges, never a previous array position.
  const rows = React.useMemo(() => items.map(item => ({ item, id: JSON.stringify(item) })), [items]);
  const matches = React.useMemo(() => term ? rows.filter(({ item }) =>
    [item.text, item.original, item.source].some(value => value?.toLowerCase().includes(term))) : rows, [rows, term]);
  function search(reset) {
    if (items.length <= pageSize && !query) return null;
    const change = value => { setQuery(value); reset(); };
    return <>
      <input type="search" aria-label="查找原话、片段或字幕" placeholder="搜索原话、原片名、标题或字幕"
        value={query} onChange={event => change(event.target.value)} onKeyDown={event => {
          if (event.key === 'Escape' && query && !isComposingKey(event)) {
            event.preventDefault();
            change('');
          }
        }} />
      {term && <small role="status">{matches.length ? `找到 ${matches.length} 条` : '没有匹配的材料'}</small>}
    </>;
  }
  return { rows, matches, search };
}

function SourceLine({ items, draft, update, interview }) {
  const [choice, setChoice] = React.useState(null);
  const selector = React.useRef(null);
  const { matches, search } = useMaterials(items);
  const index = React.useMemo(() => choice === null ? 0 : matches.findIndex(row => row.id === choice), [matches, choice]);
  const options = React.useMemo(() => matches.map(({ item }, i) => <option key={i} value={i}>
    {item.text} · {evidenceLabels[item.kind]} · {clock(item.start, true)}
  </option>), [matches]);
  // Keep the entire native picker stable while typing in the draft.
  const picker = React.useMemo(() => (
    <select ref={selector} aria-label={interview ? '报道材料' : '开场与收尾素材'} value={index}
      onChange={event => setChoice(matches[Number(event.target.value)].id)}>
      {index < 0 && <option value={-1} disabled>材料已变化，请重新选择</option>}
      {options}
    </select>
  ), [interview, matches, index, options]);
  const selected = matches[index]?.item;
  const original = selected?.original?.trim();
  const corrected = original && original !== selected.text;
  const isQuote = interview && selected?.kind === 'quote';
  const inPlace = action => evidenceInPlace(draft.body, selected.text, action);
  function apply(event, action) {
    const patch = arrangeEvidence(draft, selected, action);
    if (event.detail === 0) selector.current?.focus();
    if (patch) update(patch);
  }
  return <>
    {search(() => setChoice(null))}
    {matches.length > 0 && <div className="ve-publication-row">
      {picker}
      {selected && (isQuote
        ? <button type="button" disabled={inPlace('quote')} onClick={event => apply(event, 'quote')}>整理为引语</button>
        : <button type="button" disabled={inPlace('lead')} onClick={event => apply(event, 'lead')}>{interview ? '提到导语' : '设为开场'}</button>)}
      {selected && !interview && <button type="button" disabled={inPlace('end')} onClick={event => apply(event, 'end')}>放到结尾</button>}
    </div>}
    {selected && <>
      <small>{describeReference(selected)}
        {corrected && <><br />原转录「{original}」 · 采用校对稿「{selected.text}」</>}
      </small>
      {!corrected && <FullLine label="材料" value={selected.text} />}
    </>}
  </>;
}

export function ChapterReview({ pending, draft, update }) {
  if (!pending.length) return null;
  const matched = pending.filter(row => row.next).length;
  const unresolved = pending.length - matched;
  function apply(event, action) {
    const patch = applyChapterReview(draft, pending, action);
    if (!patch) return;
    if (event.detail === 0) event.currentTarget.closest('[role="group"]')?.focus();
    update(patch);
  }
  return <div className="ve-publication-stack">
    <small role="alert">笔记中还有 {pending.length} 条旧目录。请更新时间或在正文中修改后再确认。</small>
    <details>
      <summary>查看目录调整</summary>
      <div className="ve-publication-chapters" tabIndex={0} style={{ whiteSpace: 'pre-wrap' }}>
        {pending.map(row => row.line + ' → ' + (row.next ? chapterLine(row.next) : row.text)).join('\n')}
      </div>
    </details>
    {matched > 0 && <button type="button" onClick={event => apply(event, 'retime')}>更新目录时间（{matched}）</button>}
    {unresolved > 0 && <>
      <small>有些文字已变、被删或对应多处。可保留文字，去掉旧时间后按当前片段重新选段。请核对原话。</small>
      <button type="button" onClick={event => apply(event, 'untimed')}>保留文字并去掉旧时间（{unresolved}）</button>
    </>}
  </div>;
}

function Chapters({ items, draft, update, bodyField }) {
  const [open, setOpen] = React.useState(false);
  const [checked, setChecked] = React.useState(new Set());
  const [page, setPage] = React.useState(0);
  const summary = React.useRef(null);
  const afterAppend = React.useRef(null);
  React.useLayoutEffect(() => {
    if (!afterAppend.current) return;
    const field = bodyField.current;
    // Keep the touch keyboard closed. Tab from the summary goes straight to the note.
    afterAppend.current.focus({ preventScroll: true });
    afterAppend.current = null;
    field.setSelectionRange(field.value.length, field.value.length);
    field.scrollTop = field.scrollHeight;
    field.scrollIntoView({ block: 'center' });
  }, [open, bodyField]);
  const { rows, matches, search } = useMaterials(open ? items : []);
  const pages = Math.ceil(matches.length / pageSize);
  const current = Math.min(page, Math.max(0, pages - 1));
  const start = current * pageSize;
  const existing = React.useMemo(() => open ? existingChapterLines(draft, items) : new Set(), [open, draft, items]);
  const selection = React.useMemo(() => checked.size ? rows.filter(({ item, id }) =>
    checked.has(id) && !existing.has(chapterLine(item))).map(row => row.item) : [], [rows, checked, existing]);
  const visible = matches.slice(start, start + pageSize);
  const hidden = selection.length - visible.filter(({ item }) => selection.includes(item)).length;
  function clear(event) {
    if (event.detail === 0) summary.current?.focus();
    setChecked(new Set());
  }
  function append(event) {
    const patch = appendChapters(draft, selection, items);
    if (!patch) return;
    afterAppend.current = event.detail === 0 ? bodyField.current : summary.current;
    setChecked(new Set());
    setOpen(false);
    update(patch);
  }
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary ref={summary}>选段生成时间目录</summary>
    {open && <>
      {search(() => setPage(0))}
      {pages > 1 && <label>按成片时间分组
        <select aria-label="时间目录分组" value={current} onChange={event => setPage(Number(event.target.value))}>
          {Array.from({ length: pages }, (_, i) => <option key={i} value={i}>
            第 {i + 1} 组 · {clock(matches[i * pageSize].item.start, true)} 起
          </option>)}
        </select>
      </label>}
      <div className="ve-publication-chapters" key={current}>
        {visible.map(({ item, id }) => {
          const added = existing.has(chapterLine(item));
          return <label key={id}>
            <input type="checkbox" checked={added || checked.has(id)} disabled={added} onChange={event => {
              const next = new Set(checked);
              if (event.target.checked) next.add(id);
              else next.delete(id);
              setChecked(next);
            }} />
            <span><small>{clock(item.start, true)} · {evidenceLabels[item.kind]}</small>{item.text}</span>
          </label>;
        })}
      </div>
      {hidden > 0 && <small role="status">另有 {hidden} 条勾选未在本组显示，将一起追加。</small>}
      <div className="ve-publication-row">
        <button type="button" disabled={!selection.length} onClick={append}>按时间追加到笔记（{selection.length}）</button>
        {selection.length > 0 && <button type="button" onClick={clear}>清空勾选</button>}
      </div>
    </>}
  </details>;
}

// A narrow title row fits roughly twelve Chinese characters. Let editors
// review longer lines without changing the single-line field or its value.
function FullLine({ label, value }) {
  if (typeof value !== 'string' || value.length <= 12) return null;
  return <details style={{ minWidth: 0 }}>
    <summary>查看完整{label}</summary>
    <small style={{ display: 'block', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{value}</small>
  </details>;
}

export function PublicationTools({ platform, evidence, draft, update, copy, bodyField }) {
  const items = React.useMemo(() => {
    const usable = evidence.filter(item => !item.clipped && Number.isFinite(item.start) && item.start >= 0
      && Number.isFinite(item.end) && item.end > item.start);
    if (platform === 'xiaohongshu') return usable;
    const preferred = platform === 'wechat' ? ['quote', 'title', 'caption'] : ['quote', 'caption', 'title'];
    return preferred.flatMap(kind => usable.filter(item => item.kind === kind));
  }, [evidence, platform]);
  const fullTitle = <FullLine label="标题" value={draft.title} />;
  if (platform === 'xiaohongshu') return <section className="ve-publication-tool" aria-label="视频笔记">
    {fullTitle}
    <strong>视频笔记</strong>
    <small>按成片时间追加看点，再选封面。</small>
    {items.length > 0 && <Chapters items={items} draft={draft} update={update} bodyField={bodyField} />}
  </section>;

  const interview = platform === 'wechat';
  const firstLine = draft.body.split(/[\r\n]/, 1)[0];
  // A report may start with a standalone quote or credit before a lead is written.
  const prepend = interview && (firstLine.startsWith('摄制｜') || (firstLine.startsWith('“') &&
    draft.references?.some(item => item.kind === 'quote' && (firstLine === item.text || firstLine === '“' + item.text + '”'))));
  const opening = prepend ? '' : firstLine;
  const label = interview ? '导语' : '开场一句';
  return <section className="ve-publication-tool" aria-label={interview ? '现场报道' : '开场与收尾'}>
    {fullTitle}
    <label>{label} · 同步正文首行
      <input aria-label={label} value={opening}
        placeholder={interview ? '交代时间、活动全称和主要结果' : '把现场最有意思的一句话放在开头'}
        onChange={event => update({ body: event.target.value + (prepend ? '\n\n' + draft.body : draft.body.slice(opening.length)) })} />
    </label>
    <FullLine label={interview ? '导语' : '开场句'} value={opening} />
    <SourceLine interview={interview} items={items} draft={draft} update={update} />
    {interview ? <>
      <small>导语写明活动全称和结果。引语请核对发言人、职务和原声。</small>
      <label>摄制署名 · 同步正文
        <input aria-label="摄制署名" placeholder="校融媒体中心、学生记者或摄制团队" value={filmingCredit(draft.body)}
          onChange={event => update({ body: editFilmingCredit(draft.body, event.target.value) })} />
      </label>
    </> : <div className="ve-publication-row">
      <small>对照开头画面，结尾可留一个现场问题。</small>
      <button type="button" disabled={!opening.trim()} onClick={() => copy(opening.trim(), '已复制开场句')}>复制开场句</button>
    </div>}
  </section>;
}

export function CoverSummary({ draft }) {
  const cover = coverFor(draft);
  return cover ? <small>封面 · {coverDescription(cover)}</small> : null;
}

function LocalFrame({ url, time }) {
  const [visible, setVisible] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [displayed, setDisplayed] = React.useState(null);
  const requested = React.useRef(null);
  const player = React.useRef(null);
  const seek = React.useCallback(() => {
    const video = player.current;
    if (!video || video.readyState < 1 || requested.current === time) return;
    requested.current = time;
    setDisplayed(null);
    if (time >= video.duration || !seekMediaTime(video, time)) setFailed(true);
  }, [time]);
  React.useEffect(() => {
    if (!visible || failed) return;
    const timer = setTimeout(seek, 90);
    return () => clearTimeout(timer);
  }, [visible, failed, seek]);
  if (failed) return <small>原片预览不可用，可按时间在成片中定位。</small>;
  return <>
    <button type="button" aria-expanded={visible} onClick={() => {
      requested.current = null;
      setDisplayed(null);
      setVisible(!visible);
    }}>
      {visible ? '收起原片' : '查看原片画面'}
    </button>
    {visible && <div className="ve-publication-stack">
      <video ref={player} src={url} muted playsInline preload="auto" aria-label="封面候选原片画面"
        style={{ visibility: displayed === time ? 'visible' : 'hidden' }}
        onLoadedMetadata={seek} onError={() => setFailed(true)}
        onSeeked={event => { if (!event.currentTarget.seeking) setDisplayed(requested.current); }} />
      <small>{displayed === time ? '原片参考，成片构图和字幕以导出结果为准。' : '正在定位原片画面…'}</small>
    </div>}
  </>;
}

function FramePicker({ shots, cover, cut, previewCaptions, onSave, title, savedTime, savedIndex }) {
  const [index, setIndex] = React.useState(Math.max(savedIndex, 0));
  const [position, setPosition] = React.useState(savedIndex < 0 ? null : savedTime);
  const shot = shots[index] || shots[0];
  const point = position ?? Math.floor((shot.first + shot.last) / 2);
  const options = React.useMemo(() => shots.map((item, i) => <option key={i} value={i}>
    {clock(item.first / 1000, true)} · {item.title}
  </option>), [shots]);
  const next = selectCover(shot, point, cover?.text ?? title, cut);
  const segment = previewCaptions[timelineItemIndex(previewCaptions, next.start)];
  const cue = segment && segment.start >= 0 && segment.start <= next.start && next.start < segment.end ? segment : null;
  return <>
    <div className="ve-publication-row">
      <label>取景片段
        <select aria-label="取景片段" value={index} onChange={event => {
          setIndex(Number(event.target.value));
          setPosition(null);
        }}>
          {options}
        </select>
      </label>
      {shot.localPreview && Number.isFinite(next.sourceStart) &&
        <LocalFrame key={shot.localPreview} url={shot.localPreview} time={next.sourceStart} />}
    </div>
    <label>候选时间 · 成片 {clock(next.start, true)}
      {Number.isFinite(next.sourceStart) && ' / 原片 ' + clock(next.sourceStart, true)}
      <input type="range" min={shot.first} max={shot.last} step="1" value={point} aria-label="封面候选时间"
        aria-valuetext={clock(next.start, true)} onChange={event => setPosition(Number(event.target.value))} />
    </label>
    <small>{cue ? '此处预览字幕 · ' + cue.text : '此处无预览字幕'}。{cue?.cue?.clipped && '原话有裁切，请核对原声。'}交付前请在成片中确认画面。</small>
    <div><button type="button" disabled={savedTime === point} onClick={event => onSave(next, event)}>采用此时间点</button></div>
  </>;
}

export function PublicationCover({ shots, previewCaptions, cover, cut, onSave, title, copy, expanded }) {
  const [open, setOpen] = React.useState(Boolean(expanded));
  const summary = React.useRef(null);
  const outdated = cover && !coverMatches(cover, cut);
  const savedTime = cover && !outdated && cover.start >= 0 ? Math.round(cover.start * 1000) : -1;
  const savedIndex = savedTime < 0 ? -1 : shots.findIndex(shot => savedTime >= shot.first && savedTime <= shot.last);
  const missingFrame = cover && !outdated && savedIndex < 0;
  function saveFrame(next, event) {
    // Saving remounts the picker, removing the focused button.
    if (event.detail === 0) summary.current?.focus();
    onSave(next);
  }
  return <details className="ve-publication-cover" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary ref={summary}>封面选帧{cover && cover.start >= 0 && ' · ' + clock(cover.start, true)}
      {outdated && ' · 旧版待重选'}{missingFrame && ' · 时间待重选'}</summary>
    {open && <div className="ve-publication-stack">
      {cover && <>
        <small>{outdated ? '旧版记录' : '已记录'} · {coverDescription(cover)}</small>
        {missingFrame && <small role="alert">记录的时间不在可选片段内，请重新选帧或移除选帧。</small>}
        <div className="ve-publication-row">
          <label>封面字
            <input aria-label="封面字" value={cover.text} onChange={event => onSave({ ...cover, text: event.target.value })} />
          </label>
          <button type="button" disabled={!cover.text.trim()} onClick={() => copy(cover.text.trim(), '已复制封面字')}>复制封面字</button>
          <button type="button" onClick={event => saveFrame(null, event)}>移除选帧</button>
        </div>
      </>}
      {shots.length ? <FramePicker key={cover?.sourceVersion + '/' + cover?.start} shots={shots} cover={cover} cut={cut}
        savedTime={savedTime} savedIndex={savedIndex} title={title} previewCaptions={previewCaptions}
        onSave={saveFrame} /> : <small>当前没有可单独选帧的画面片段。</small>}
    </div>}
  </details>;
}
