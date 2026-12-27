import React from 'react';
import { Input } from './ui';
import { parseXiaohongshuShare } from './utils/activityIntelImport';

export default function ArticleLinkFields({ fieldId, draft, onChange, disabled, maxUrlLength }) {
  function changeLink(value, share = parseXiaohongshuShare(value)) {
    const suggest = draft.suggestedTitle || !draft.title.trim();
    const title = suggest ? share?.title || '' : draft.title;
    onChange({ ...draft, url: share?.url || value, title, suggestedTitle: suggest && !!title });
  }

  // Read before a single-line input strips newlines or truncates a long share.
  function paste(event) {
    const value = event.clipboardData.getData('text/plain');
    const share = parseXiaohongshuShare(value);
    if (!share) return;
    event.preventDefault();
    changeLink(value, share);
  }

  return <>
    <div className="album-field">
      <label className="album-field-label" htmlFor={fieldId + '-url'}>原文链接</label>
      <Input id={fieldId + '-url'} type="url" inputMode="url" placeholder="粘贴链接或小红书分享文案"
        required maxLength={maxUrlLength} value={draft.url} disabled={disabled}
        onPaste={paste} onChange={value => changeLink(value)} />
    </div>
    <div className="album-field">
      <label className="album-field-label" htmlFor={fieldId + '-title'}>报道标题</label>
      <Input id={fieldId + '-title'} required maxLength={255} value={draft.title} disabled={disabled}
        onPaste={paste} onChange={title => onChange({ ...draft, title, suggestedTitle: false })} />
    </div>
  </>;
}
