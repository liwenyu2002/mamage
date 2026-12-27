import React from 'react';
import { Button, SegmentedControl, Select, Toast } from './ui';
import { ExcerptDialog } from './NewsExcerpt';
import { appendExcerpt } from './utils/newsExcerpt';
import { getToken, subscribeSessionChange, tabWorkspaceHeaders } from './services/sessionToken';
import { parseRecordId } from './utils/recordId';
import { CHANNELS, isSocialChannel } from './utils/mediaPlatforms';
import { plainTextToManuscriptMarkdown } from './utils/manuscriptHandoff';

const destinations = [{ value: 'material', label: '写作材料' }, { value: 'body', label: '稿件正文' }];
const binding = () => tabWorkspaceHeaders(getToken());
const label = source => [source.name, source.edition,
  source.originName && source.originName !== source.name && `来自${source.originName}编辑台`].filter(Boolean).join(' · ');

export default function NewsLocalManuscript({ target, workspaceId, material, saveError }) {
  const { userId, channel, body, limit } = target;
  const [loading, setLoading] = React.useState(false);
  const [dialog, setDialog] = React.useState(null);
  const [destination, setDestination] = React.useState('material');
  const request = React.useRef(null);
  React.useLayoutEffect(() => {
    const unsubscribe = subscribeSessionChange(() => {
      request.current = null;
      setLoading(false);
      setDialog(null);
    });
    return () => { request.current = null; unsubscribe(); };
  }, []);

  if (!parseRecordId(userId) || (workspaceId !== null && !parseRecordId(workspaceId)) ||
      !CHANNELS.some(item => item.key === channel)) return null;
  async function open() {
    const scope = binding();
    if (!scope || scope['x-mamage-unit-id'] !== String(workspaceId ?? 'legacy')) {
      Toast.warning('工作空间已变化，请重新打开编辑台');
      return;
    }
    const id = Symbol();
    request.current = id;
    setLoading(true);
    try {
      const { currentManuscriptSources } = await import(/* webpackChunkName: "video-manuscripts" */ './utils/videoManuscripts');
      if (id !== request.current || scope !== binding()) return;
      const read = () => currentManuscriptSources(userId, workspaceId, channel);
      const options = read();
      if (!options.length) { Toast.info('当前工作空间没有可摘录的其他平台本机稿件'); return; }
      setDestination('material');
      setDialog({ scope, read, options, index: 0, revision: 0, body, material });
    } catch {
      if (id === request.current) Toast.warning('暂时无法读取本机稿件，请重试');
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  const current = dialog?.options[dialog.index];
  const insert = destination === 'body';
  function take(excerpt) {
    if (binding() !== dialog.scope) {
      setDialog(null);
      Toast.warning('账号或工作空间已变化，请重新选择');
      return false;
    }
    const options = dialog.read();
    const index = options.findIndex(source => source.id === current.id);
    const latest = options[index];
    if (!latest || latest.revision !== current.revision || latest.editAt !== current.editAt ||
        latest.savedAt !== current.savedAt || latest.title !== current.title || latest.body !== current.body) {
      setDialog(latest ? { ...dialog, options, index, revision: dialog.revision + 1 } : null);
      Toast.warning(latest ? '本机稿件已更新，请从新版本重新选段' : '本机稿件已移除，请重新选择');
      return false;
    }
    // Only the checked text crosses editors. Never interpret a literal image marker as a gallery attachment.
    const text = insert && !isSocialChannel(channel) ? plainTextToManuscriptMarkdown(excerpt) : excerpt;
    const combined = appendExcerpt(insert ? body : material, text);
    if (combined.length > limit) {
      Toast.warning(`追加后${insert ? '正文' : '材料'}超过 ${limit} 字，请减少选段`);
      return false;
    }
    return target.onApply(combined, destination);
  }

  return <>
    <Button size="small" theme="borderless" loading={loading} onClick={open} aria-label="从本机稿件选段">
      <span><span className="news-action-detail">从</span>本机<span className="news-action-detail">稿件</span>选段</span>
    </Button>
    {current && <ExcerptDialog key={`${dialog.index}:${dialog.revision}`} label="从本机稿件选段" searchable
      original={{ ...current, label: label(current) }}
      changed={body !== dialog.body || material !== dialog.material}
      replaceLabel={insert ? body ? '追加到正文末尾' : '插入正文' : '追加到材料'}
      onUse={take} onClose={() => setDialog(null)}>
      <div className="news-import-preview" style={{ display: 'grid', gap: 8, marginBottom: 12, minWidth: 0 }}>
        {dialog.options.length > 1 && <Select aria-label="选择本机稿件" value={dialog.index}
          style={{ minWidth: 0, width: '100%' }} onChange={value => setDialog({ ...dialog, index: Number(value) })}>
          {dialog.options.map((source, i) => <option key={source.id} value={i}>
            {label(source)} · {source.title || source.body.slice(0, 36)}
          </option>)}
        </Select>}
        <SegmentedControl compact label="取用位置" value={destination} onChange={setDestination} options={destinations} />
        <span>仅取用勾选的文字，保留本稿配图和话题。</span>
        {saveError && <span role="alert">{saveError === 'conflict' ? '其他页面更新了目标稿，请重新核对后取用。'
          : '本机未能保存稿件，请释放空间后重试。'}</span>}
      </div>
    </ExcerptDialog>}
  </>;
}
