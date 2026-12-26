import React from 'react';
import { activityRequest } from './activityAssetsApi';
import collectRelatedReports from './collectRelatedReports';

export async function searchReports(query, signal, projectId) {
  if (!query || query.length > 8192) return [];
  const album = projectId == null ? '' : '&projectId=' + encodeURIComponent(projectId);
  const data = await activityRequest('/search?preview=1&q=' + encodeURIComponent(query) + album, { signal });
  return collectRelatedReports(data.events || [], query);
}

export function ReportSnippet({ query, article }) {
  const { excerpt, summary } = article;
  const terms = /^https?:\/\//i.test(query) ? [] : query.toLowerCase().split(/\s+/).slice(0, 6);
  const fields = [excerpt, summary].filter(Boolean).map(s => s.replace(/\s+/g, ' ').trim());
  const text = fields.find(value => terms.some(word => value.toLowerCase().includes(word))) || fields[0];
  if (!text) return null;
  const lower = text.toLowerCase();
  const term = terms.find(word => lower.includes(word));
  const index = term ? lower.indexOf(term) : -1;
  return <p className="report-snippet">{index < 0 ? text : <>{text.slice(0, index)}<mark>{text.slice(index, index + term.length)}</mark>
    {text.slice(index + term.length)}</>}</p>;
}
