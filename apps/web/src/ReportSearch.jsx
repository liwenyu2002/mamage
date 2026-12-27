import React from 'react';
import { ScanFace, ZoomIn } from 'lucide-react';
import { activityRequest } from './activityAssetsApi';
import collectRelatedReports from './collectRelatedReports';
import SearchMatchText from './SearchMatchText';
import { parseRecordId } from './utils/recordId';
import './RelatedReports.css';

const MATCH_LABELS = { photo: '配图出镜', photoCandidate: '照片含人物', text: '正文提及', credit: '署名' };
const PREVIEW_LENGTH = 48;

export async function searchReports(query, signal, projectId) {
  if (!query || query.length > 8192) return [];
  const album = projectId == null ? '' : '&projectId=' + encodeURIComponent(projectId);
  const data = await activityRequest('/search?preview=1&q=' + encodeURIComponent(query) + album, { signal });
  return collectRelatedReports(data.events || [], query);
}

export function ReportSnippet({ query, article, compact = false, onOpenPhoto }) {
  // Only the search service knows whether a person appears in a matched photo.
  const kinds = Array.isArray(article.matchKinds)
    ? Object.keys(MATCH_LABELS).filter(kind => article.matchKinds.includes(kind)) : [];
  if (compact && article.illustration?.caption) {
    const text = article.illustration.caption;
    const term = query.split(/\s+/).find(word => word && text.toLowerCase().includes(word.toLowerCase()));
    return <>
      <span className="report-match-kinds"><span data-kind="caption">图注</span></span>
      <p className="report-snippet"><SearchMatchText text={text} term={term} /></p>
    </>;
  }
  // For a single-term credit match show the actual byline around the name.
  // In multi-term queries a snippet may contain only the activity, not the credit.
  const showCredit = kinds.includes('credit') && !/\s/.test(query) &&
    article.excerpt?.toLowerCase().includes(query.toLowerCase());
  return <>
    {kinds.length > 0 && <span className="report-match-kinds">
      {kinds.map(kind => {
        const candidate = kind === 'photoCandidate';
        const photo = candidate || kind === 'photo';
        const label = MATCH_LABELS[kind];
        const hint = candidate ? '系统匹配，未经人工确认' : undefined;
        const canPreview = photo && typeof onOpenPhoto === 'function' && parseRecordId(article.matchedPhotoId);
        const content = <>{photo && (canPreview ? <ZoomIn size={14} aria-hidden="true" /> : <ScanFace size={13} aria-hidden="true" />)}
          {label}{candidate && <small>AI</small>}</>;
        if (!canPreview) return <span key={kind} data-kind={kind} title={hint}>{content}</span>;
        return <button key={kind} type="button" data-kind={kind} title={hint || '预览出镜照片'}
          aria-label={`${label}${hint ? '（' + hint + '）' : ''}，预览《${article.title || '报道'}》的匹配照片`}
          onClick={() => onOpenPhoto(article.matchedPhotoId)}>{content}</button>;
      })}
    </span>}
    {(!compact || !kinds.length || kinds.includes('text') || showCredit) &&
      <ReportExcerpt query={query} article={article} compact={compact} />}
  </>;
}

// Keep the hit near the start of the row and the button's spoken description short.
function compactExcerpt(text, index, beforeCount) {
  const prefix = Array.from(text.slice(0, index));
  const rest = Array.from(text.slice(index));
  const before = prefix.length > beforeCount + 1 ? '…' + prefix.slice(-beforeCount).join('') : prefix.join('');
  return before + (rest.length > PREVIEW_LENGTH ? rest.slice(0, PREVIEW_LENGTH).join('') + '…' : rest.join(''));
}

function ReportExcerpt({ query, article, compact }) {
  const { excerpt, summary } = article;
  const terms = /^https?:\/\//i.test(query) ? [] : query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  const fields = [excerpt, summary].map(s => s?.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const text = fields.find(value => terms.some(word => value.toLowerCase().includes(word))) || fields[0];
  if (!text) return null;
  const lower = text.toLowerCase();
  const term = terms.find(word => lower.includes(word));
  const preview = compact ? compactExcerpt(text, term ? lower.indexOf(term) : 0, article.matchKinds?.[0] === 'credit' ? 10 : 2) : text;
  return <p className="report-snippet"><SearchMatchText text={preview} term={term} /></p>;
}
