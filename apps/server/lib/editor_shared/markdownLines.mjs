// Keep source lines intact when a writer pastes a fenced example or indented code.
export function markdownLines(value) {
  let fence = '';
  return String(value || '').split('\n').map(line => {
    const delimiter = /^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/.exec(line);
    if (fence) {
      if (delimiter && delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = '';
      return { line, literal: true, fence };
    }
    if (delimiter && !(delimiter[1][0] === '`' && delimiter[2].includes('`'))) {
      fence = delimiter[1];
      return { line, literal: true, fence };
    }
    return { line, literal: /^(?: {4}|\t)/.test(line) };
  });
}

export function reviewRole({ line, literal }) {
  return !literal && /^\s*(?:[-*]\s+)?(?:\*{1,2}|_{1,2})?(初审|终审)(?:\*{1,2}|_{1,2})?\s*[：:|｜]/.exec(line)?.[1];
}

export function appendArticleBlock(source, block, eol = source.includes('\r\n') ? '\r\n' : '\n') {
  const fence = markdownLines(source).at(-1)?.fence;
  let head = source.endsWith('\r') ? source + '\n' : source;
  if (fence) head += (head.endsWith('\n') ? '' : eol) + fence;
  if (head && !head.endsWith(eol + eol)) head += head.endsWith('\n') ? eol : eol + eol;
  return head + block;
}
