import React from 'react';
import { Input } from './ui';
import { IconSearch } from './ui/icons';

// Only live typing waits. Enter, header searches, reloads and browser history
// already supply a committed query and should reach the search service at once.
export default function AlbumSearchInput({ query, entryKey, onSubmit }) {
  const [text, setText] = React.useState(query);
  const pending = React.useRef();
  const composing = React.useRef(false);

  React.useLayoutEffect(() => {
    setText(query);
    return () => clearTimeout(pending.current);
  }, [query, entryKey]);

  function submit(value) {
    clearTimeout(pending.current);
    const next = value.trim();
    if (next !== query.trim()) onSubmit(next);
  }

  function input(value) {
    setText(value);
    clearTimeout(pending.current);
    if (composing.current) return;
    if (!value) submit('');
    else pending.current = setTimeout(() => submit(value), 360);
  }

  return <Input className="detail-search-input" value={text} onChange={input}
    placeholder="描述画面、人物或质量要求" prefix={<IconSearch />} showClear
    onCompositionStart={() => {
      composing.current = true;
      clearTimeout(pending.current);
    }}
    onCompositionEnd={event => {
      composing.current = false;
      input(event.currentTarget.value);
    }}
    onEnterPress={() => { if (!composing.current) submit(text); }} />;
}
