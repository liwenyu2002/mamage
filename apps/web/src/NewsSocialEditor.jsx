import React from 'react';
import NewsExcerpt from './NewsExcerpt';
import { ArrowLeft, ArrowRight, Check, Download, ImagePlus, X } from 'lucide-react';
import { Button, Modal, Toast } from './ui';
import PhotoImage from './PhotoImage';
import NewsPhotoPicker from './NewsPhotoPicker';
import { isComposingKey } from './utils/keyboard';
import { findSocialFactLocation } from './utils/newsFactLocation';
import { displayTopic, inlineTopicMatches, parseTopics, socialDeliveryText, topicNames } from './utils/socialNote';
import { assignmentFor, NOTE_MODES } from './utils/newsAssignment';
import { getMediaThumbnail } from './utils/photoMedia';
import './NewsSocialEditor.css';

// Use MaMage's writing guidance, including the longest supported note style.
const rangeEnd = ({ targetWords }) => Number(targetWords.split('-').at(-1));
const writingGuidance = {
  weibo: rangeEnd(assignmentFor('weibo')),
  xiaohongshu: Math.max(...NOTE_MODES.map(mode => rangeEnd(assignmentFor('xiaohongshu', mode.value)))),
};

function DeliveryNotes({ note, platform, bodyLength }) {
  const { title, body } = socialDeliveryText(note);
  if (!title.trim() && !body.trim()) return null;
  const guidance = writingGuidance[platform];
  const long = bodyLength > guidance;
  if (!long && note.photos.length) return null;
  return <aside aria-label="交付提醒">
    {long && <p>正文（含话题）超过 {guidance} 字的写作参考，可保留长文，发布前请确认是否需要精简。</p>}
    {!note.photos.length && <p>当前无配图，将按纯文字交付。如需封面或配图，可从图库选图。</p>}
  </aside>;
}

export function DeliveryButton({ note, workspaceId, platform }) {
  const running = React.useRef(null);
  const [status, setStatus] = React.useState(null);
  React.useEffect(() => () => {
    const request = running.current;
    running.current = null;
    request?.abort();
  }, [workspaceId, platform]);
  async function save() {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setStatus({ done: 0, total: note.photos.length });
    try {
      const { downloadMediaDelivery } = await import(/* webpackChunkName: "media-delivery" */ './utils/mediaDelivery');
      const count = await downloadMediaDelivery({
        ...socialDeliveryText(note), photos: note.photos, platform, workspaceId,
        signal: controller.signal, onProgress: progress => {
          if (running.current === controller) setStatus(progress);
        },
      });
      if (!controller.signal.aborted) Toast.success(`已打包文案和 ${count} 张照片`);
    } catch (error) {
      if (!controller.signal.aborted) Toast.error(error.message || '打包失败，请重试');
    } finally {
      if (running.current === controller) {
        running.current = null;
        setStatus(null);
      }
    }
  }
  if (status) return <Button size="small" onClick={() => running.current?.abort()}>取消打包 {status.done}/{status.total}</Button>;
  return <Button size="small" type="primary" icon={<Download size={15} />} disabled={!note.body && !note.title && !note.photos.length}
    title="按顺序打包照片、标题和正文" onClick={save}>下载图文包</Button>;
}

function Picture({ photo, index }) {
  return <PhotoImage src={getMediaThumbnail(photo)} fallbackSrc={photo.url} alt={`配图 ${index + 1}`}
    draggable={false} decoding="async" loading="lazy" unavailable={<span>图片暂不可用</span>} />;
}

function PhotoOrder({ photos, materialPhotos, workspaceId, onChange }) {
  const [focused, setFocused] = React.useState(null);
  const [picking, setPicking] = React.useState(false);
  const index = Math.max(0, photos.findIndex(photo => photo.id === focused));
  const current = photos[index];
  const strip = React.useRef(null);
  // Only move the horizontal filmstrip. scrollIntoView would also move the draft.
  React.useLayoutEffect(() => {
    const root = strip.current, target = root?.children[index];
    if (!target || root.scrollWidth <= root.clientWidth) return;
    const { left, right } = root.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    if (box.left < left + 4) root.scrollLeft += box.left - left - 4;
    else if (box.right > right - 4) root.scrollLeft += box.right - right + 4;
  }, [index, current?.id]);
  const move = target => {
    if (!current || target < 0 || target >= photos.length || target === index) return;
    const next = [...photos];
    next.splice(index, 1);
    next.splice(target, 0, current);
    setFocused(current.id);
    onChange({ photos: next });
  };
  return <section className="news-note-images" aria-label="发布配图">
    <div className="news-note-label">
      <strong>配图 {photos.length || ''}</strong>
      <Button size="small" theme="borderless" icon={<ImagePlus size={16} />} onClick={() => setPicking(true)}>从图库选图</Button>
    </div>
    {current ? <>
      <figure className="news-note-main-photo">
        <Picture photo={current} index={index} />
        <figcaption>{index === 0 ? '封面' : `第 ${index + 1} 张`}</figcaption>
      </figure>
      <div ref={strip} className="news-note-thumbnails" role="group" aria-label="图片顺序">
        {photos.map((photo, i) => <button type="button" key={photo.id} onClick={() => setFocused(photo.id)}
          aria-pressed={index === i} aria-label={i === 0 ? '封面图' : `选中第 ${i + 1} 张`}>
          <Picture photo={photo} index={i} /><span>{i + 1}</span>
        </button>)}
      </div>
      <div className="news-note-reorder">
        <Button size="small" disabled={!index} onClick={() => move(0)}>{index ? '设为封面' : '已是封面'}</Button>
        <Button size="small" aria-label="图片前移" theme="borderless" icon={<ArrowLeft />} disabled={!index} onClick={() => move(index - 1)} />
        <Button size="small" aria-label="图片后移" theme="borderless" icon={<ArrowRight />} disabled={index === photos.length - 1} onClick={() => move(index + 1)} />
        <Button size="small" aria-label="移除当前配图" theme="borderless" icon={<X />}
          onClick={() => {
            setFocused(photos[index + 1]?.id ?? photos[index - 1]?.id ?? null);
            onChange({ photos: photos.filter(photo => photo.id !== current.id) });
          }} />
      </div>
    </> : <button type="button" className="news-photo-empty" onClick={() => setPicking(true)}>
      <ImagePlus aria-hidden />选择封面和配图
    </button>}
    {picking && <NewsPhotoPicker workspaceId={workspaceId} photos={photos} materialPhotos={materialPhotos} onClose={() => setPicking(false)}
      onConfirm={selected => { onChange({ photos: selected }); setPicking(false); }} />}
  </section>;
}

function PublishedNote({ note, platform, bodyLength }) {
  const [index, setIndex] = React.useState(0);
  const microblog = platform === 'weibo';
  const { photos } = note;
  const { title, body } = socialDeliveryText(note);
  const current = Math.min(photos.length - 1, index);
  return <section role="tabpanel" aria-label="稿件预览" className="news-note-preview">
    <article>
      {!microblog && photos.length > 0 && <>
        <figure className="news-note-main-photo"><Picture photo={photos[current]} index={current} /></figure>
        {photos.length > 1 && <div className="news-note-reorder">
          <Button theme="borderless" aria-label="上一张配图" icon={<ArrowLeft />} disabled={!current} onClick={() => setIndex(current - 1)} />
          <span aria-live="polite">{current + 1} / {photos.length}</span>
          <Button theme="borderless" aria-label="下一张配图" icon={<ArrowRight />} disabled={current === photos.length - 1} onClick={() => setIndex(current + 1)} />
        </div>}
      </>}
      {title && <h3>{title}</h3>}
      <p>{body}</p>
      {microblog && photos.length > 0 && <div className="news-note-grid">{photos.map((photo, i) => <Picture key={photo.id} photo={photo} index={i} />)}</div>}
    </article>
    <DeliveryNotes note={note} platform={platform} bodyLength={bodyLength} />
  </section>;
}

export default function NewsSocialEditor({ workspaceId, platform, note, original, material, materialPhotos, onChange, view, locateRequest }) {
  const [topic, setTopic] = React.useState('');
  const [removingTopic, setRemovingTopic] = React.useState(null);
  const microblog = platform === 'weibo';
  const body = React.useRef(null);
  const title = React.useRef(null);
  const topics = React.useRef(null);
  const located = React.useRef(null);
  const add = () => {
    const incoming = parseTopics(topic);
    if (!incoming.length) return;
    const hashtags = topicNames([...note.hashtags, ...incoming]);
    if (hashtags.length !== note.hashtags.length) onChange({ hashtags });
    setTopic('');
  };
  const matchesFor = tag => inlineTopicMatches(note.text, note.hashtags).filter(match => match.topic === tag);
  const removeTopic = tag => {
    if (matchesFor(tag).length) setRemovingTopic(tag);
    else onChange({ hashtags: note.hashtags.filter(topic => topic !== tag) });
  };
  const locateInlineTopic = () => {
    const [first] = matchesFor(removingTopic);
    setRemovingTopic(null);
    if (!first) return;
    requestAnimationFrame(() => {
      body.current?.focus();
      body.current?.setSelectionRange(first.start, first.end);
    });
  };
  const removeInlineTopic = () => {
    const text = matchesFor(removingTopic).reverse().reduce((value, { start, end }) =>
      value.slice(0, start) + value.slice(end), note.text);
    onChange({ text, hashtags: note.hashtags.filter(topic => topic !== removingTopic) });
    setRemovingTopic(null);
  };
  React.useLayoutEffect(() => {
    if (!locateRequest || view !== 'editor' || located.current === locateRequest) return;
    located.current = locateRequest;
    const location = findSocialFactLocation(note, locateRequest.issue, tag => displayTopic(platform, tag));
    if (!location) {
      Toast.info('无法唯一定位，请对照核对项查看原文');
      return;
    }
    if (location.target === 'topic') {
      const chip = topics.current?.querySelectorAll(':scope > button')[location.index];
      chip?.focus();
      chip?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const node = location.target === 'title' ? title.current : body.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(location.from, location.to);
  }, [locateRequest, view, note, platform]);
  const bodyLength = [...note.body].length;
  if (view === 'preview') return <PublishedNote note={note} platform={platform} bodyLength={bodyLength} />;
  return <div role="tabpanel" aria-label="编辑稿件" className="news-note-editor">
    <PhotoOrder photos={note.photos} materialPhotos={materialPhotos} workspaceId={workspaceId} onChange={onChange} />
    <section className="news-note-copy">
      {!microblog && <label>
        <span className="news-note-label"><strong>笔记标题</strong><span>{[...note.title].length} 字</span></span>
        <textarea aria-label="笔记标题" className="news-note-title" rows={2} ref={title} placeholder="输入标题" value={note.title}
          onKeyDown={event => {
            if (event.key !== 'Enter' || isComposingKey(event)) return;
            event.preventDefault();
            body.current?.focus();
          }}
          onChange={event => onChange({ title: event.target.value.replace(/[\r\n]+/g, ' ') }, 'title')} />
      </label>}
      <div className="news-note-label">
        <strong>{microblog ? '微博正文' : '笔记正文'}</strong>
        <NewsExcerpt original={original} material={material} text={note.text} onUse={text => onChange({ text })} />
        <span>{bodyLength} 字{note.hashtags.length > 0 ? '（含话题）' : ''}</span>
      </div>
      <label className="news-note-body">
        <textarea aria-label={microblog ? '微博正文' : '笔记正文'} ref={body} value={note.text}
          rows={microblog ? 8 : 11} placeholder="写下或粘贴正文" onChange={e => onChange({ text: e.target.value }, 'text')} />
      </label>
      <div className="news-note-label"><strong>话题</strong></div>
      <div className="news-note-topics" ref={topics}>
        {note.hashtags.map(tag => <button type="button" key={tag} aria-label={`移除话题 ${tag}`}
          onClick={() => removeTopic(tag)}>{displayTopic(platform, tag)} <X size={13} /></button>)}
        <div>
          <input value={topic} aria-label="添加话题" placeholder="输入话题，回车添加" onChange={e => setTopic(e.target.value)}
            onBlur={add} onKeyDown={e => {
              if (e.key === 'Enter' && !isComposingKey(e)) { e.preventDefault(); add(); }
            }} />
          <button type="button" aria-label="确认添加话题" disabled={!topic.trim()}
            onMouseDown={event => event.preventDefault()} onClick={add}><Check size={16} /></button>
        </div>
      </div>
      {removingTopic && <Modal visible title="移除正文话题？" width={400} lockBackground
        onCancel={() => setRemovingTopic(null)} cancelText="取消" okText="同时移除" onOk={removeInlineTopic}>
        <p>正文也含有 {displayTopic(platform, removingTopic)}。可同时移除，或先定位到正文核对。</p>
        <Button size="small" onClick={locateInlineTopic}>定位到正文</Button>
      </Modal>}
      <DeliveryNotes note={note} platform={platform} bodyLength={bodyLength} />
    </section>
  </div>;
}
