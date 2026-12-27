import React from 'react';
import { prepareNewsSubmission, completeNewsSubmission } from './utils/newsSubmission';
import { assertCurrentSession, getToken, sessionHeaders } from './services/sessionToken';
import { Button, TextArea } from './ui';
import { IconSparkleAI, IconClose } from './ui/icons';
import { request } from './services/request';
import { pollEditorJob } from './services/editorJobPolling';
import { revisionSource, revisionPhotoReferences, applyRevision, revisionTarget, contextualRevisionTarget, requiresExactSelection, revisionContinuation, REVISION_ACTIONS } from './utils/newsRevision';
import { contentSignature } from './utils/newsArticle';
import { floatingPosition } from './utils/newsEditorSelection';
import { parseNewsMarkdown } from './utils/newsMarkdown';
import DOMPurify from './utils/articlePurifier';
import PreviewBody from './ui/PreviewBody';
import './NewsDraftChat.css';

export const NewsRevisionEnvironment = React.createContext('api');
function read(key, execution) {
  try {
    const raw = key ? localStorage.getItem(key) : null;
    const saved = JSON.parse(raw) || {};
    if (saved.execution === execution) return { ...saved, raw };
    if (key && (saved.pending || saved.proposal)) localStorage.setItem(`${key}:before-execution-scope`, JSON.stringify(saved));
    return { raw };
  } catch { return {}; }
}
function proposalPreview(markdown) {
  return DOMPurify.sanitize(parseNewsMarkdown(markdown), { FORBID_TAGS: ['img'], RETURN_DOM_FRAGMENT: true });
}

export default function NewsDraftChat({ article, storageKey, headers, disabled, onApply, selection, onHighlightChange }) {
  const execution = React.useContext(NewsRevisionEnvironment);
  const [initial] = React.useState(() => read(storageKey, execution));
  const [pending, setPending] = React.useState(initial.pending || null);
  const [proposal, setProposal] = React.useState(initial.proposal || null);
  const [context, setContext] = React.useState(initial.context || initial.pending || null);
  const [question, setQuestion] = React.useState(initial.version === 2 ? initial.question || '' : '');
  const [instruction, setInstruction] = React.useState('');
  const [scope, setScope] = React.useState(initial.proposal ? 'proposal' : 'selection');
  const current = React.useMemo(() => {
    const base = proposal?.base;
    // AiNewsWriter requires exact text before writing. Only photo descriptions use the normalized signature.
    if (!base || (article.title || '') !== base.title || article.markdown !== base.markdown) return false;
    return article.photos === base.photos || contentSignature({ photos: article.photos }) === contentSignature({ photos: base.photos });
  }, [article, proposal]);
  const [open, setOpen] = React.useState(() => Boolean(initial.pending || current));
  const openReason = React.useRef(initial.pending || initial.proposal ? 'resume' : 'selection');
  const [anchor, setAnchor] = React.useState(initial.pending?.anchor || initial.proposal?.anchor || null);
  const [position, setPosition] = React.useState({ left: 12, top: 100, width: 420 });
  const panel = React.useRef(null);
  const [error, setError] = React.useState('');
  const [storageFailed, setStorageFailed] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [epoch, setEpoch] = React.useState(0);
  const busy = React.useRef(false);
  const savedRaw = React.useRef(initial.raw);
  const settled = React.useRef(null);
  const knownReceipt = React.useRef(initial.pending ? null : initial.knownReceipt || initial.context?.clientRequestId);
  const receiptKey = storageKey && `${storageKey}:revision:${execution}`;
  const alive = React.useRef(true);
  const working = React.useMemo(() => current ? { ...article, title: proposal.title, markdown: proposal.markdown } : article, [article, current, proposal]);
  const selectionCurrent = selection?.markdown === article.markdown;
  const highlight = pending?.highlight || (scope === 'proposal' ? proposal?.highlight : selectionCurrent ? selection : context?.highlight);
  React.useLayoutEffect(() => {
    onHighlightChange?.(open && highlight?.markdown === article.markdown ? highlight : null);
  }, [open, highlight, article.markdown, onHighlightChange]);
  React.useEffect(() => () => onHighlightChange?.(null), [onHighlightChange]);
  React.useEffect(() => { if (proposal) setScope('proposal'); }, [proposal]);
  React.useEffect(() => {
    if (selection?.markdown === article.markdown && (selection.text || selection.explicit)) {
      openReason.current = 'selection'; setScope('selection'); setAnchor(selection.anchor); setOpen(true);
      if (!pending) { setQuestion(''); setInstruction(''); setError(''); }
    }
    else if (!selection && openReason.current === 'selection') setOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection]);
  const anchorRef = React.useRef(anchor);
  const panelHeight = React.useRef(0);
  anchorRef.current = anchor;
  const place = React.useCallback(() => {
    const viewport = window.visualViewport;
    const next = floatingPosition(anchorRef.current, { height: panelHeight.current, width: 420 }, {
      width: viewport?.width || innerWidth, height: viewport?.height || innerHeight,
      left: viewport?.offsetLeft || 0, top: viewport?.offsetTop || 0,
    });
    setPosition(previous => previous.left === next.left && previous.top === next.top
      && previous.width === next.width && previous.maxHeight === next.maxHeight ? previous : next);
  }, []);
  React.useLayoutEffect(() => {
    if (!open) return undefined;
    const element = panel.current;
    const viewport = window.visualViewport;
    panelHeight.current = element.getBoundingClientRect().height;
    let frame;
    const schedule = () => {
      if (frame != null) return;
      frame = requestAnimationFrame(() => { frame = null; place(); });
    };
    const observer = new ResizeObserver(([entry]) => {
      const height = entry.borderBoxSize?.[0]?.blockSize ?? element.offsetHeight;
      if (height === panelHeight.current) return;
      panelHeight.current = height;
      schedule();
    });
    observer.observe(element, { box: 'border-box' });
    window.addEventListener('resize', schedule); viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    const outside = event => { if (!panel.current?.contains(event.target)) setOpen(false); };
    const escape = event => { if (event.key === 'Escape') setOpen(false); };
    let scrollX = window.scrollX, scrollY = window.scrollY;
    const scroll = event => {
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      const dx = window.scrollX - scrollX, dy = window.scrollY - scrollY;
      scrollX = window.scrollX; scrollY = window.scrollY;
      if (dx || dy) setAnchor(previous => previous ? { x: previous.x - dx, top: previous.top - dy, bottom: previous.bottom - dy } : previous);
    };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    document.addEventListener('scroll', scroll, true);
    return () => {
      observer.disconnect(); cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule); viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
      document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); document.removeEventListener('scroll', scroll, true);
    };
  }, [open, place]);
  React.useLayoutEffect(() => { if (open) place(); }, [open, anchor, place]);
  React.useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const checkSnapshot = React.useCallback(() => {
    try {
      if (storageKey && localStorage.getItem(storageKey) === savedRaw.current) return true;
    } catch {
      setError('无法读取本机改稿记录，请检查浏览器存储后重试。');
      return false;
    }
    setError('其他页面已更新这份改稿，请重新打开草稿。');
    return false;
  }, [storageKey]);
  const remember = React.useCallback((value, failureMessage) => {
    if (!checkSnapshot()) return false;
    try {
      const raw = JSON.stringify({ version: 2, execution, ...value });
      if (raw !== savedRaw.current) localStorage.setItem(storageKey, raw);
      savedRaw.current = raw;
      setStorageFailed(false);
      return true;
    } catch {
      if (failureMessage) setError(failureMessage);
      else setStorageFailed(true);
      return false;
    }
  }, [storageKey, execution, checkSnapshot]);
  const acknowledge = React.useCallback(() => {
    const id = settled.current;
    if (!id) return;
    knownReceipt.current = id;
    settled.current = null;
    completeNewsSubmission(receiptKey, id, id).catch(() => {});
  }, [receiptKey]);
  React.useEffect(() => {
    // A reload can interrupt the IndexedDB acknowledgement after the local decision.
    const id = initial.knownReceipt;
    if (id) completeNewsSubmission(receiptKey, id, id).catch(() => {});
  }, [initial.knownReceipt, receiptKey]);
  React.useEffect(() => {
    if (pending || (!proposal && !context && !question && !settled.current)) return;
    if (remember({ proposal, context, question })) acknowledge();
  }, [pending, proposal, context, question, acknowledge, remember]);
  const resolveProposal = adopt => {
    if (!proposal || pending || busy.current || (adopt && (!current || disabled))) return;
    // Closing the panel is reversible. Only an explicit decision retires the
    // snapshot, keeping the receipt for an identical request after undo/reload.
    const id = settled.current || knownReceipt.current;
    if (!remember({ knownReceipt: id }, '无法保存处理结果，请释放浏览器空间后重试。建议仍保留。')) return;
    acknowledge();
    if (adopt) onApply(proposal);
    setProposal(null); setContext(null); setQuestion(''); setInstruction(''); setError(''); setOpen(false);
  };
  React.useEffect(() => {
    if (!pending || submitting) return undefined;
    return pollEditorJob(`/api/wechat-compositions/revision/${pending.clientRequestId}`, {
      headers,
      onResult(result) {
        const plan = result?.plan;
        if (!plan) return false;
        settled.current = pending.clientRequestId;
        if (plan.questions?.length) {
          setQuestion(plan.questions.join('\n'));
          setPending(null); setProposal(null); setError(''); return true;
        }
        let revised;
        try { revised = applyRevision(pending.working || pending.base, plan); }
        catch (failure) { setError(failure.message); setPending(null); return true; }
        let continuationTarget = null, continuationError = '';
        try { continuationTarget = revisionContinuation(pending, plan, revised); }
        catch (failure) { continuationError = failure.message; }
        setProposal({ ...revised, base: pending.base, instruction: pending.instruction, mode: pending.mode, target: pending.target,
          anchor: pending.anchor, label: pending.label, highlight: pending.highlight,
          changes: plan.blocks.filter(block => pending.source.blocks.find(old => old.uid === block.uid)?.text !== block.text)
            .map(block => ({ ...block, original: pending.source.blocks.find(old => old.uid === block.uid)?.text || '' })),
          continuationTarget, continuationError });
        setPending(null); setError(''); return true;
      },
      onFailed(error) {
        settled.current = pending.clientRequestId;
        setError(error || '改稿未完成，原稿已保留');
        setPending(null);
      },
      onForbidden: () => setError('无法读取此账号或空间的改稿任务'),
      onMissingReceipt: () => setError('任务尚未确认，可重试提交同一条要求'),
      onError: () => setError('正在重新连接，原稿已保留'),
    });
  }, [pending, epoch, headers, submitting]);
  const submit = async (snapshot, newIntent = false) => {
    if (busy.current || disabled) return;
    busy.current = true; setSubmitting(true); setError('');
    const token = getToken();
    let submittedId;
    try {
      if (!checkSnapshot()) return;
      const data = {
        source: snapshot.source, instruction: snapshot.instruction,
        mode: snapshot.mode || 'custom', target: snapshot.target || null, originalSelection: snapshot.originalSelection || null, conversation: snapshot.conversation || [],
        form: { ...snapshot.base.formValues, confirmedParticipantNames: snapshot.base.participantChips || [] }, interviewText: snapshot.base.interviewText || '',
        selectedPhotos: revisionPhotoReferences(snapshot.working || snapshot.base),
      };
      const intent = await prepareNewsSubmission(receiptKey, data, {
        knownReceipt: knownReceipt.current,
        previousRequestId: snapshot.clientRequestId,
        replaceRequestId: newIntent ? snapshot.clientRequestId : undefined,
        confirmNew: () => alive.current && token === getToken() && (newIntent || !snapshot.clientRequestId) &&
          window.confirm('是否确认发起新的 AI 改稿？新任务会另计用量，已有任务可能仍在处理。'),
      });
      if (!intent || !alive.current) return;
      assertCurrentSession(token);
      if (!newIntent && snapshot.clientRequestId && intent.clientRequestId !== snapshot.clientRequestId) {
        setError('这份稿件的改稿任务已在其他页面变更，请重新打开草稿。');
        return;
      }
      const next = { ...snapshot, clientRequestId: intent.clientRequestId };
      // Keep the existing draft recovery snapshot durable before any network write.
      if (!remember({ pending: next }, '无法保存改稿进度。请重新打开草稿，或释放浏览器存储后重试。')) return;
      settled.current = null;
      setPending(next); setProposal(null); setContext(next); setQuestion(''); setInstruction('');
      submittedId = next.clientRequestId;
      await request('/api/wechat-compositions/revision', {
        method: 'POST', headers: sessionHeaders(token, headers), data: { ...data, clientRequestId: next.clientRequestId },
      });
      if (alive.current && token === getToken()) setEpoch(value => value + 1);
    } catch (failure) {
      if (alive.current && token === getToken()) {
        setError(failure.message || '暂未确认改稿任务，原稿已保留');
        const sourceUnavailable = failure.details?.code === 'ACTIVITY_SOURCE_UNAVAILABLE';
        if (sourceUnavailable && submittedId) settled.current = submittedId;
        if (sourceUnavailable || [400, 413, 422].includes(failure.status)) {
          setPending(null);
          setInstruction(snapshot.instruction);
        }
      }
    } finally { busy.current = false; if (alive.current) setSubmitting(false); }
  };
  const send = (action = 'custom') => {
    if ((!instruction.trim() && action === 'custom') || pending || busy.current || disabled) return;
    try {
      const answering = (question || !selectionCurrent) && !proposal && context && contentSignature(article) === contentSignature(context.base);
      const sourceArticle = answering ? context.working || article : scope === 'selection' && selectionCurrent ? article : working;
      if (scope === 'selection' && !selectionCurrent && !answering) throw Error('选区已变化，请重新选择正文');
      const fullSource = revisionSource(sourceArticle);
      const actionLabel = REVISION_ACTIONS.find(item => item.value === action)?.label || '修改';
      const followUp = current && scope === 'proposal';
      if (followUp && proposal.continuationError) throw Error(proposal.continuationError);
      if (followUp && context?.originalSelection && requiresExactSelection(instruction.trim())) throw Error('请先采用或放弃建议，再重新选中文字进行精确修改');
      if (!followUp && !selectionCurrent && !answering) throw Error('请在正文中重新选择要修改的位置');
      const requestMode = followUp ? 'custom' : answering ? context.mode || action : action;
      const initialTarget = followUp ? proposal.continuationTarget : answering ? context.target : revisionTarget(action, 'selection', fullSource, selection);
      const expanded = followUp ? { target: initialTarget, originalSelection: null } : answering
        ? contextualRevisionTarget(requestMode, context.originalSelection || initialTarget, fullSource, instruction.trim())
        : contextualRevisionTarget(action, initialTarget, fullSource, instruction.trim());
      const { target, originalSelection } = expanded;
      const conversation = followUp || answering ? [
        ...(context?.conversation || []).slice(-2),
        ...(context?.instruction ? [{ role: 'user', text: context.instruction }] : []),
        ...(question ? [{ role: 'assistant', text: question }] : []),
      ].slice(-4) : [];
      const snapshot = { base: article, working: sourceArticle === article ? undefined : sourceArticle, source: fullSource, instruction: instruction.trim() || (followUp ? actionLabel : ''), mode: requestMode, target, originalSelection,
        highlight: followUp ? proposal.highlight : answering ? context.highlight : selection,
        anchor, label: followUp ? proposal.label : answering ? context.label : selection?.text ? `已选 ${selection.ranges?.length || 1} 段 · ${selection.text.length} 字` : '当前段落',
        conversation };
      submit(snapshot);
    } catch (failure) { setError(failure.message); }
  };
  const resumable = pending || proposal || error || (context && question);
  const followUp = current && scope === 'proposal';
  const label = pending?.label || (scope === 'proposal' ? proposal?.label : null)
    || (selection?.text ? `已选 ${selection.text.length} 字${selection.ranges?.length > 1 ? ` · ${selection.ranges.length} 段` : ''}` : context?.label || '当前段落');
  return <>
    {!open && resumable ? <button type="button" className="news-revision-resume" onClick={() => { openReason.current = 'resume'; setScope(proposal ? 'proposal' : 'selection'); setOpen(true); }}>
      <IconSparkleAI />{pending ? 'AI 修改中' : proposal ? '查看修改建议' : '补充材料'}</button> : null}
    {open ? <section ref={panel} className="news-draft-chat news-context-chat" role="dialog" aria-modal="false" aria-label="AI 就地改稿" style={position}>
    <div className="news-chat-heading"><IconSparkleAI /><strong>{label}</strong>
      <button type="button" aria-label="关闭 AI 浮窗" title="关闭" onClick={() => setOpen(false)}><IconClose /></button></div>
    {(pending?.originalSelection || (scope === 'proposal' && context?.originalSelection)) ? <p className="news-chat-scope">允许为衔接调整同一句文字，句外内容保持不变</p> : null}
    <div className="news-chat-presets">
      {REVISION_ACTIONS.filter(item => ['polish', 'shorten', 'expand', ...(followUp ? [] : ['complete', 'add_paragraph'])].includes(item.value)).map(item =>
        <button type="button" key={item.value} disabled={submitting || Boolean(pending) || disabled || (!followUp && !selectionCurrent) || (item.value === 'complete' && selection?.ranges?.length > 1)}
          onPointerDown={event => event.preventDefault()} onClick={() => send(item.value)}>{item.value === 'expand' ? '扩充' : item.label}</button>)}
    </div>
    {pending ? <p className="news-chat-pending" role="status"><span className="news-status-dot" />后台改稿中</p> : null}
    {question ? <p className="news-chat-question" role="status">{question}</p> : null}
    {error ? <p className="news-input-error" role="alert">{error}</p> : null}
    {storageFailed && !error && <p className="news-input-error" role="status">{proposal
      ? '浏览器未能保存这次改稿，离开页面前请先采用或复制建议。' : '浏览器未能保存这次改稿，请检查本机存储空间。'}</p>}
    {pending && error ? <>
      <Button size="small" disabled={submitting || disabled} onClick={() => submit(pending)}>重试改稿任务</Button>
      <Button size="small" theme="borderless" disabled={submitting || disabled} onClick={() => submit(pending, true)}>另发新任务</Button>
    </> : null}
    {proposal && scope === 'proposal' ? <div className="news-chat-proposal">
      <div className="news-chat-proposal-preview" aria-label="修改建议">
        {(proposal.changes || [{ text: proposal.markdown }]).map((change, index) => <div key={index} className="news-chat-comparison">
          {change.original ? <div><span className="news-chat-comparison-label">原文</span>
            <PreviewBody value={change.original} render={proposalPreview} /></div> : null}
          <div><span className="news-chat-comparison-label">建议</span>
            <PreviewBody value={change.text} render={proposalPreview} /></div>
        </div>)}
      </div>
      {!current ? <p role="status">稿件已修改，无法直接采用。你可以复制需要的内容。</p> : null}
      <div className="news-chat-actions">
        <Button size="small" type="primary" disabled={!current || disabled || submitting} onClick={() => resolveProposal(true)}>采用修改</Button>
        <Button size="small" theme="borderless" disabled={submitting} onClick={() => resolveProposal(false)}>放弃建议</Button>
      </div>
    </div> : null}
    <div className="news-chat-input"><TextArea aria-label="改稿要求" value={instruction} onChange={setInstruction} rows={2} maxLength={2000}
      placeholder="希望怎么改？" disabled={Boolean(pending) || disabled}
      onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); send(); } }} />
      <Button type="primary" size="small" icon={<IconSparkleAI />} disabled={!instruction.trim() || Boolean(pending) || disabled || submitting} onClick={() => send()}>{followUp ? '继续调整' : '发送'}</Button></div>
  </section> : null}</>;
}
