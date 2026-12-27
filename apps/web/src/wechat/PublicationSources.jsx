import React from 'react';
import { articleUrl } from '../../../server/lib/editor_shared/publication.mjs';
import { Button, Modal } from '../ui';
import '../PublishedReference.css';

function visiblePublicationClips(clips, doc) {
  const ids = new Set(doc.map(block => block.uid));
  return clips.filter(clip => Array.isArray(clip?.uids) && clip.uids.some(id => ids.has(id)) &&
    typeof clip.title === 'string' && typeof clip.text === 'string');
}

// The committed document stays the same during typing. Match by block ID even after the text changes.
export default React.memo(function PublicationSources({ clips, doc }) {
  const [open, setOpen] = React.useState(false);
  const visible = visiblePublicationClips(clips, doc);
  if (!visible.length) return null;
  return <>
    <Button size="small" theme="borderless" aria-haspopup="dialog"
      onClick={() => setOpen(true)}>已发稿出处（{visible.length}）</Button>
    {open && <Modal visible lockBackground className="published-reference" title="已发稿出处" width={560}
      footer={null} onCancel={() => setOpen(false)}>
      <div className="pr-content">
        <p className="pr-meta">以下为追加时的原文选段，仅保存在本机草稿中。</p>
        {visible.map(clip => {
          const url = typeof clip.url === 'string' && articleUrl(clip.url);
          return <section className="pr-confirm" key={clip.uids[0]}>
            <div className="pr-description">
              <span className="pr-meta">{[clip.platformName, clip.publishedOn].filter(Boolean).join(' · ')}</span>
              <strong>{clip.title}</strong>
              {url && <a href={url} target="_blank" rel="noopener noreferrer">{url}</a>}
            </div>
            <div className="pr-body">{clip.text}</div>
          </section>;
        })}
      </div>
    </Modal>}
  </>;
});
