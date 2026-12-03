import React from 'react';
import './CollegeWindowTags.css';

export default function CollegeWindowTags({ tags, limit }) {
  if (!Array.isArray(tags) || !tags.length) return null;
  const displayed = limit ? tags.slice(0, limit) : tags;
  const remaining = tags.length - displayed.length;
  return <ul className="college-window-tags" aria-label="照片标签">
    {displayed.map(tag => <li key={tag}>{tag}</li>)}
    {remaining > 0 && <li title={tags.slice(displayed.length).join('、')} aria-label={'另有 ' + remaining + ' 个标签'}>+{remaining}</li>}
  </ul>;
}
