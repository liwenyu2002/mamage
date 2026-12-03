import React from 'react';

// Keep the source spelling and whitespace intact for selections, screen readers and clipboard copies.
export default function SearchMatchText({ text, term }) {
  if (typeof text !== 'string' || !term) return text;
  const literal = String(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(literal, 'iu').exec(text);
  if (!match) return text;
  return <>{text.slice(0, match.index)}<mark className="search-text-match">{match[0]}</mark>{text.slice(match.index + match[0].length)}</>;
}
