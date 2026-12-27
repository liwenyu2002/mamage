import { followsXhsCard, xhsPhotoIds } from './xhsPages.mjs';

// Only reflow still-adjacent pages from the same automatic split. A manually
// inserted poster, a separate design or a changed theme stops the run.
export function xhsCardRun(pages, target) {
  const index = pages.indexOf(target);
  const follows = i => followsXhsCard(pages[i - 1], pages[i]) && pages[i].theme === pages[i - 1].theme;
  let start = index, end = index + 1;
  while (start > 0 && follows(start)) start--;
  while (end < pages.length && follows(end)) end++;
  return { start, end, position: index - start };
}

// A fresh design consumes the raw pages it uses. Editing an existing card
// never removes a separate slide that uses the same photo.
export function placeXhsCards(pages, target, cards) {
  if (!target) return [...pages, ...cards];
  if (target.kind === 'card') {
    const { start, end } = xhsCardRun(pages, target);
    return [...pages.slice(0, start), ...cards, ...pages.slice(end)];
  }
  const used = new Set(xhsPhotoIds(cards));
  const next = [];
  for (const page of pages) {
    if (page === target) next.push(...cards);
    if (page.kind === 'photo' && used.has(page.photoId)) continue;
    next.push(page);
  }
  return next;
}
