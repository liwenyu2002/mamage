import React from 'react';
import NewsExcerpt from './NewsExcerpt';
import { Check, Hash, X } from 'lucide-react';
import { Button, Modal, Toast } from './ui';
import NewsSocialPhotos, { socialCaption } from './NewsSocialPhotos';
import MissingPhotos from './NewsSocialRecovery';
import { isComposingKey } from './utils/keyboard';
import { findSocialFactLocation } from './utils/newsFactLocation';
import { displayTopic, inlineTopicMatches, parseTopics, socialDeliveryText, topicNames } from './utils/socialNote';
import { assignmentFor, NOTE_MODES } from './utils/newsAssignment';
import { xhsNoteText } from './utils/xhsCardText.mjs';
import './NewsSocialEditor.css';

const countImages = note => note.xhsPages?.length ?? note.photos.length;

// Use MaMage's writing guidance, including the longest supported note style.
const rangeEnd = ({ targetWords }) => Number(targetWords.split('-').at(-1));
const writingGuidance = {
  weibo: rangeEnd(assignmentFor('weibo')),
  xiaohongshu: Math.max(...NOTE_MODES.map(mode => rangeEnd(assignmentFor('xiaohongshu', mode.value)))),
};

function DeliveryNotes({ note, platform, bodyLength, assignment }) {
  const { title, body } = socialDeliveryText(note);
  const hasCopy = title.trim() || body.trim();
  if (!hasCopy && !countImages(note)) return null;
  const xhs = platform === 'xiaohongshu';
  const missingText = !note.text.trim() && !note.xhsPages;
  const repeated = xhs && title.trim() && note.text.trimStart().split(/\r?\n/, 1)[0].trim() === title.trim();
  // A target is editorial guidance, never a hard platform limit. For a
  // generic note without a selected style, allow long campus reports.
  const custom = assignment?.targetWordsEdited || (xhs && assignment?.noteMode);
  const guidance = (custom && rangeEnd(assignment)) || writingGuidance[platform];
  const checklist = xhs && hasCopy && (assignment?.noteMode === 'notice'
    ? '逐场核对面向对象、时间、地点、报名截止时间和报名入口。'
    : assignment?.noteMode === 'invitation' && '核对征集内容、提交渠道和截止时间。');
  const long = bodyLength > guidance;
  const withoutPhotos = !countImages(note) && !note.missingPhotoIds.length && !note.xhsPagesInvalid;
  if (!checklist && !long && !withoutPhotos && !missingText && !repeated) return null;
  return <aside aria-label="交付提醒">
    {checklist && <p>{checklist}</p>}
    {missingText && <p>{note.hashtags.length ? '正文只有话题。' : '正文为空。'}可补充活动经过或参与方式。</p>}
    {repeated && <p>首行与笔记标题相同，核对是否需要保留两次。</p>}
    {long && <p>正文（含话题）超过 {guidance} 字的写作参考，可保留长文，发布前请确认是否需要精简。</p>}
    {withoutPhotos && <p>当前无配图，将按纯文字交付。{xhs ? '也可以用标题和正文做图。' : '如需配图，可从图库选图。'}</p>}
  </aside>;
}

function DeliveryCopy({ note }) {
  const { title, body } = socialDeliveryText(note);
  const parts = [];
  let cursor = 0;
  for (const { start, end } of inlineTopicMatches(body, note.hashtags)) {
    parts.push(body.slice(cursor, start), <strong key={start}>{body.slice(start, end)}</strong>);
    cursor = end;
  }
  return <>
    {title && <h3>{title}</h3>}
    <p>{parts}{body.slice(cursor)}</p>
  </>;
}

function DeliveryReview({ note, microblog, bodyLength }) {
  const [open, setOpen] = React.useState(false);
  const { title, body } = socialDeliveryText(note);
  if ((!title && !body && !countImages(note)) || note.xhsPagesInvalid) return null;
  const missing = note.missingPhotoIds.length;
  const captions = !open || missing ? [] : note.xhsPages ? note.xhsPages.map(page =>
    page.kind === 'photo' && socialCaption(note.photos.find(photo => Number(photo.id) === page.photoId))) : note.photos.map(socialCaption);
  return <details className="news-note-review" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>核对交付内容
      <span>{!microblog && (title.trim() ? '含标题 · ' : '无标题 · ')}{bodyLength} 字 · {missing ? `缺图 ${missing} 张` : `${countImages(note)} 张图`}</span>
    </summary>
    {open && <>
      <DeliveryCopy note={note} />
      {captions.some(Boolean) && <div className="news-note-captions">
        <strong>图题.txt</strong>
        {captions.map((caption, i) => caption && <p key={i}>图片/{String(i + 1).padStart(2, '0')}{i === 0 && '_封面'}：{caption}</p>)}
      </div>}
    </>}
  </details>;
}

function PublishedNote({ note, platform, bodyLength, assignment, selection }) {
  const microblog = platform === 'weibo';
  const pictures = note.xhsPagesInvalid || note.missingPhotoIds.length ? <MissingPhotos note={note} />
    : <NewsSocialPhotos preview {...selection} note={note} microblog={microblog} />;
  return <section role="tabpanel" aria-label="稿件预览" className="news-note-preview" data-platform={platform}>
    <article>
      {!microblog && pictures}
      <DeliveryCopy note={note} />
      {microblog && pictures}
    </article>
    <DeliveryNotes assignment={assignment} note={note} platform={platform} bodyLength={bodyLength} />
  </section>;
}

function WeiboTopics({ note, body, onChange, footer }) {
  const insert = tag => {
    const field = body.current;
    const { value, selectionStart: start, selectionEnd: end } = field;
    const selected = tag ? '' : value.slice(start, end);
    const [name] = topicNames([tag || selected]);
    if (!name || /[#＃]/u.test(name) || /[\r\n]/u.test(selected)) {
      Toast.info('请在微博正文中选中一个话题词');
      return;
    }
    const token = displayTopic('weibo', name);
    const from = start + selected.length - selected.trimStart().length;
    const to = tag ? start : start + selected.trimEnd().length;
    const text = value.slice(0, from) + token + value.slice(to);
    const hashtags = topicNames([...note.hashtags, name]);
    // Inserting inside an existing tag would silently move the broken tag to the footer.
    const splitsTopic = inlineTopicMatches(value, note.hashtags).some(match =>
      (match.start < from && from < match.end) || (match.start < to && to < match.end));
    if (splitsTopic || !inlineTopicMatches(text, hashtags).some(match => match.start === from && match.end === from + token.length)) {
      Toast.info('请避开链接和已有的话题标记，再选择插入位置');
      return;
    }
    if (text !== value || hashtags.length !== note.hashtags.length) onChange({ text, hashtags });
    requestAnimationFrame(() => {
      if (body.current !== field || field.value !== text) return;
      field.focus();
      field.setSelectionRange(from + token.length, from + token.length);
    });
  };
  return <div className="news-note-inline">
    <Button size="small" theme="borderless" icon={<Hash size={15} />} onMouseDown={event => event.preventDefault()}
      onClick={() => insert()}>选词加话题</Button>
    {footer.length ? <select aria-label="将文末话题移到光标处" value="" onChange={event => insert(event.target.value)}>
      <option value="" disabled>文末话题移到光标处</option>
      {footer.map(tag => <option key={tag} value={tag}>{displayTopic('weibo', tag)}</option>)}
    </select> : <span>短讯参考 {assignmentFor('weibo').targetWords} 字</span>}
  </div>;
}

export default function NewsSocialEditor({ userId, workspaceId, getDraftSnapshot, assignment, platform, note, original, material, materialPhotos, onChange, view, locateRequest,
  topicField, topic, setTopic }) {
  const [removingTopic, setRemovingTopic] = React.useState(null);
  const microblog = platform === 'weibo';
  const body = React.useRef(null);
  const title = React.useRef(null);
  const topics = React.useRef(null);
  const topicHintId = React.useId();
  const located = React.useRef(null);
  const add = () => {
    const incoming = parseTopics(topic);
    if (!incoming.length) {
      if (topic.trim()) Toast.info('请输入话题名称，或清空后继续');
      topicField.current?.focus();
      return;
    }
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
  const bodyLength = React.useMemo(() => [...note.body].length, [note.body]);
  const [selectedId, onSelectId] = React.useState(null);
  const pasteRef = React.useRef(null);
  const pasteImage = event => pasteRef.current?.(event);
  const selection = { workspaceId, userId, selectedId, onSelectId };
  if (view === 'preview') return <PublishedNote assignment={assignment} selection={selection} note={note} platform={platform} bodyLength={bodyLength} />;
  const inline = new Set(note.inlineHashtags);
  const footer = note.hashtags.filter(tag => !inline.has(tag));
  const pendingTopic = !!topic.trim();
  const canTakeText = !microblog && !note.title.trim() && !note.text.trim() &&
    note.xhsPages?.some(page => page.kind === 'card' && (page.title.trim() || page.body.trim()));
  const pictures = note.xhsPagesInvalid || note.missingPhotoIds.length
    ? <MissingPhotos note={note} workspaceId={workspaceId} materialPhotos={materialPhotos} onChange={onChange} />
    : <NewsSocialPhotos note={note} microblog={microblog} materialPhotos={materialPhotos}
      getDraftSnapshot={getDraftSnapshot} referenceText={material} pasteRef={pasteRef}
      {...selection} onChange={onChange} />;
  return <div role="tabpanel" aria-label="编辑稿件" className="news-note-editor" data-platform={platform}>
    {!microblog && pictures}
    <section className="news-note-copy">
      {!microblog && <label>
        <span className="news-note-label"><strong>笔记标题</strong><span>{[...note.title].length} 字</span></span>
        <textarea aria-label="笔记标题" className="news-note-title" rows={2} ref={title} placeholder="用一句话点出活动亮点" value={note.title} onPaste={pasteImage}
          onKeyDown={event => {
            if (event.key !== 'Enter' || isComposingKey(event)) return;
            event.preventDefault();
            body.current?.focus();
          }}
          onChange={event => onChange({ title: event.target.value.replace(/[\r\n]+/g, ' ') }, 'title')} />
      </label>}
      <div className="news-note-label">
        <strong>{microblog ? '微博正文' : '笔记正文'}</strong>
        {canTakeText && <Button theme="borderless" size="small"
          onClick={() => onChange(xhsNoteText(note.xhsPages))}>从图卡取字</Button>}
        <NewsExcerpt original={original} material={material} text={note.text} onUse={text => onChange({ text })} />
        <span>{bodyLength} 字{note.hashtags.length > 0 ? '（含话题）' : ''}</span>
      </div>
      <label className="news-note-body">
        <textarea aria-label={microblog ? '微博正文' : '笔记正文'} ref={body} value={note.text} onPaste={pasteImage}
          rows={microblog ? 5 : 11} placeholder={microblog ? '先写现场消息或报名要点' : '从现场细节写起，分段补充活动经过、收获或参与方式'}
          onChange={e => onChange({ text: e.target.value }, 'text')} />
      </label>
      {microblog && <WeiboTopics body={body} note={note} onChange={onChange} footer={footer} />}
      <div className="news-note-label">
        <strong>{microblog ? '微博话题' : '笔记话题'}</strong>
        {note.hashtags.length > 0 && <span>行内 {inline.size} · 文末 {footer.length}</span>}
      </div>
      <div className="news-note-topics" ref={topics}>
        {note.hashtags.map(tag => <button type="button" key={tag} aria-label={`移除话题 ${tag}`}
          onClick={() => removeTopic(tag)}>{displayTopic(platform, tag)} <X size={13} /></button>)}
        <div className="news-topic-entry">
          <input ref={topicField} value={topic} aria-label="添加话题" aria-describedby={topicHintId} enterKeyHint="done"
            placeholder={microblog ? '输入文末话题' : '输入话题'} onChange={e => setTopic(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !isComposingKey(e)) { e.preventDefault(); add(); }
              if (e.key === 'Escape' && !isComposingKey(e) && topic) {
                e.preventDefault();
                e.stopPropagation();
                setTopic('');
              }
            }} />
          <button type="button" aria-label="确认添加话题" disabled={!pendingTopic}
            onMouseDown={event => event.preventDefault()} onClick={add}><Check size={16} aria-hidden="true" />添加</button>
          <span id={topicHintId}>{pendingTopic ? '待确认，点添加或按回车' : '多个话题之间用逗号分隔'}</span>
        </div>
      </div>
      {removingTopic && <Modal visible title="移除正文话题？" width={400} lockBackground
        onCancel={() => setRemovingTopic(null)} cancelText="取消" okText="同时移除" onOk={removeInlineTopic}>
        <p>正文也含有 {displayTopic(platform, removingTopic)}。可同时移除，或先定位到正文核对。</p>
        <Button size="small" onClick={locateInlineTopic}>定位到正文</Button>
      </Modal>}
    </section>
    {microblog && pictures}
    {!!(note.title || note.text || note.hashtags.length || countImages(note)) && <div className="news-note-checks">
      <DeliveryReview note={note} microblog={microblog} bodyLength={bodyLength} />
      <DeliveryNotes assignment={assignment} note={note} platform={platform} bodyLength={bodyLength} />
    </div>}
  </div>;
}
