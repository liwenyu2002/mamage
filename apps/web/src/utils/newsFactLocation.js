function occurrences(text, needle, checkNumberBoundary = false) {
  const starts = [];
  const digit = /[0-9０-９]/;
  for (let from = text.indexOf(needle); from !== -1; from = text.indexOf(needle, from + 1)) {
    const end = from + needle.length;
    if (checkNumberBoundary && ((digit.test(needle[0]) && digit.test(text[from - 1] || ''))
      || (digit.test(needle.at(-1)) && digit.test(text[end] || '')))) continue;
    starts.push(from);
  }
  return starts;
}

const clean = value => typeof value === 'string' ? value.trim() : '';

// Positions in plain text blocks map directly to ProseMirror offsets. Search captions
// as text, keeping URLs, image metadata and Markdown delimiters outside the selection.
export function findNewsFactLocation(doc, title, issue) {
  const blocks = [];
  if (title) blocks.push({ target: 'title', offset: 0, text: title });
  doc.forEach((node, pos) => {
    if (node.isTextblock && node.textContent) blocks.push({ target: 'body', offset: pos + 1, text: node.textContent });
  });
  return locateText(blocks, issue);
}

function locateText(fields, issue) {
  const word = clean(issue?.word);
  const anchor = word || clean(issue?.found);
  const context = clean(issue?.snippet).replace(/^…|…$/g, '').trim();
  const blocks = issue?.target === 'title' || issue?.target === 'body'
    ? fields.filter(block => block.target === issue.target) : fields;

  const find = (needle, numberBoundary, regions = blocks) => regions.flatMap(({ target, offset, text }) =>
    occurrences(text, needle, numberBoundary).map(start => ({
      target, from: offset + start, to: offset + start + needle.length,
    })));
  const unique = matches => matches.length === 1 ? matches[0] : null;
  const contextMatches = hint => {
    if (!hint) return [];
    return find(hint, false).map(({ target, from }) => ({ target, offset: from, text: hint }));
  };

  // Legacy excerpts can straddle a block boundary or include a Markdown heading prefix.
  const lineHints = [...new Set(context.split(/\r?\n/).map(line => line.trim().replace(/^#{1,6}\s+/, ''))
    .filter(line => anchor && line !== anchor && line.includes(anchor)))];
  for (const hints of [[context], lineHints]) {
    const regions = hints.flatMap(contextMatches);
    if (!regions.length || (hints.length === 1 && hints[0] === anchor)) continue;
    const exact = anchor ? find(anchor, !word, regions) : [];
    if (exact.length) return unique(exact);
    if (!word) return unique(regions.map(({ target, offset, text }) => ({ target, from: offset, to: offset + text.length })));
  }
  return anchor ? unique(find(anchor, !word)) : null;
}

// Use the checked output for offsets. In the editor, standalone tags live in
// their own controls and Weibo can add a closing # to an inline tag.
export function findSocialFactLocation(note, issue, formatTag) {
  const fields = [{ target: 'title', offset: 0, text: note.title }, { target: 'body', offset: 0, text: note.body }];
  const checked = fields.find(field => field.target === issue.target)?.text;
  const exact = issue.word && Number.isSafeInteger(issue.index) && issue.index >= 0 &&
    checked?.startsWith(issue.word, issue.index);
  const location = exact
    ? { target: issue.target, from: issue.index, to: issue.index + issue.word.length }
    : locateText(fields, issue);
  if (!location || location.target === 'title') return location;
  const inline = new Set(note.inlineHashtags);
  let end = note.body.length;
  for (let i = note.hashtags.length - 1; i >= 0; i--) {
    const tag = note.hashtags[i];
    if (inline.has(tag)) continue;
    const start = end - formatTag(tag).length;
    if (location.from >= start && location.to <= end) return { target: 'topic', index: i };
    end = start - 1;
  }
  const inEditor = offset => offset - (note.insertedClosers || []).filter(pos => pos < offset).length;
  const from = inEditor(location.from);
  const to = inEditor(location.to);
  if (from >= to || to > note.text.length) return null;
  return { target: 'body', from, to };
}
