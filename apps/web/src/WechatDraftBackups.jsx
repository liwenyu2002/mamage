import React from 'react';
import { Modal, Button, SegmentedControl, Toast } from './ui';
import { IconTrash } from './ui/icons';
import { listCompositions, getComposition, deleteComposition } from './services/wechatCompositionService';
import { saveWechatBackup, layoutBackupFields, verifyWechatLayout } from './services/wechatBackupService';
import { compositionBackupKind } from './utils/wechatDraftState';
import './WechatDraftBackups.css';

function contentBackupFields({ source, article }) {
  // Markdown parsing assigns fresh node IDs. A backup of the same content needs stable IDs on replay.
  const doc = source.doc.map((block, index) => ({ ...block, uid: `backup-${index + 1}` }));
  return { title: source.title, doc, sourceDocument: article, blockConfig: null };
}

export async function saveDraftBackup({ scopeKey, kind, source, headers, isCurrent, onVerified }) {
  await saveWechatBackup({
    scopeKey, kind, headers, isCurrent,
    archive: kind === 'layout' ? layoutBackupFields(source) : contentBackupFields(source),
    verify: onVerified ? async (saved, requestHeaders) => {
      await verifyWechatLayout(saved.id, requestHeaders, source);
      onVerified();
    } : undefined,
  });
  Toast.success(`${kind === 'content' ? '内容稿' : '排版稿'}已备份`);
}

export default function WechatDraftBackups({ headers, onClose, draftName, currentArticle, currentLayout, isBusy,
  onRestoreContent, onRestoreLayout, onRestoreError }) {
  const [kind, setKind] = React.useState('content');
  const [items, setItems] = React.useState([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(null);
  const [epoch, setEpoch] = React.useState(0);
  // A late response or detached confirmation must not outlive this dialog.
  const lifetime = React.useRef(null);
  React.useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    return () => controller.abort();
  }, []);
  React.useEffect(() => {
    let active = true;
    setLoading(true); setError('');
    listCompositions(headers).then(response => { if (active) setItems(response.items || []); })
      .catch(() => { if (active) setError('备份列表暂时无法读取'); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [epoch, headers]);
  const confirmRestore = (full, signal) => {
    // Older backups identify their type by name. Keep the clicked row's type if details omit it.
    const detailKind = compositionBackupKind(full) ?? full.draftKind;
    if (full.isBackup === false || (detailKind && detailKind !== kind)) throw Error('备份类型已变化，请刷新列表后重试');
    const isContent = kind === 'content';
    const current = isContent ? currentArticle() : currentLayout();
    const label = isContent ? '内容稿' : '排版稿';
    if (isContent && isBusy()) { Toast.info('内容稿仍在后台生成，请完成后再恢复'); return; }
    Modal.confirm({ signal, title: `恢复${label}？`,
      content: `将用备份${draftName(full)}恢复${current ? `当前${label}${draftName(current)}` : `本篇${label}`}。${isContent
        ? '现有排版稿保持不变。' : '替换前会保留当前排版稿。'}`, okText: '确认恢复', onOk: () => {
        if (signal.aborted) return;
        try {
          if (isContent) {
            if (isBusy()) throw Error('内容稿仍在生成，请完成后再恢复');
            if (typeof full.sourceDocument?.markdown !== 'string') throw Error('这份备份缺少内容稿');
            onRestoreContent(full.sourceDocument);
          } else onRestoreLayout(full);
          onClose();
        } catch (error) { onRestoreError(error, '恢复失败，原稿已保留'); }
      } });
  };
  const restore = async item => {
    setBusy(item.id); setError('');
    const signal = lifetime.current;
    try {
      const full = await getComposition(item.id, headers);
      if (!signal.aborted) confirmRestore(full, signal);
    } catch (failure) { setError(failure.message || '无法恢复该备份'); }
    finally { setBusy(null); }
  };
  const backups = items.filter(item => compositionBackupKind(item) === kind);
  return <Modal visible title="稿件备份" onCancel={onClose} footer={null} width={720}>
    <div className="wechat-backups">
      <SegmentedControl label="备份类型" value={kind} onChange={setKind} options={[{ value: 'content', label: '内容稿' }, { value: 'layout', label: '排版稿' }]} />
      {loading ? <p role="status">正在读取备份…</p> : null}
      {error ? <p role="alert">{error} <Button size="small" onClick={() => setEpoch(value => value + 1)}>重试</Button></p> : null}
      {backups.map(item => <div className="wechat-backup-row" key={item.id}>
        <div><strong>{item.title || item.name}</strong><small>{new Date(item.updatedAt).toLocaleString('zh-CN')} · {item.blockCount} 个内容块</small></div>
        <Button size="small" disabled={busy !== null} onClick={() => restore(item)}>恢复{kind === 'content' ? '内容稿' : '排版稿'}</Button>
        <Button size="small" theme="borderless" icon={<IconTrash />} title="删除此备份" aria-label={`删除备份 ${item.id}`} disabled={busy !== null}
          onClick={() => Modal.confirm({ signal: lifetime.current, title: '删除这份备份？', content: '仅删除此备份，不影响当前内容稿和排版稿。', okText: '删除备份', onOk: async () => {
            setBusy(item.id); try { await deleteComposition(item.id, headers); setItems(previous => previous.filter(row => row.id !== item.id)); }
            catch (failure) { setError('删除失败，请重试'); } finally { setBusy(null); }
          } })} />
      </div>)}
      {!loading && !error && !backups.length ? <p>暂无{kind === 'content' ? '内容稿' : '排版稿'}备份</p> : null}
    </div>
  </Modal>;
}
