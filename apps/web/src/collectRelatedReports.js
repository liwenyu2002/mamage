import { publicArticleUrl } from './utils/activityIntelImport.js';

const normalizeTitle = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

function matchPriority({ matchKinds, illustration }) {
  // Legacy or unclassified hits stay neutral. Only explicit credits rank lower.
  if (!Array.isArray(matchKinds)) return 0;
  if (matchKinds.includes('photo')) return 4;
  if (matchKinds.includes('photoCandidate')) return 3;
  if (illustration?.caption) return 2;
  if (matchKinds.includes('text')) return 1;
  return matchKinds.includes('credit') ? -1 : 0;
}

function byAlbum(a, b) {
  return Number(b.exactAlbum) - Number(a.exactAlbum) || b.score - a.score;
}

export default function collectRelatedReports(events, query) {
  const search = normalizeTitle(query);
  const terms = search.split(' ').filter(Boolean).slice(0, 6);
  const results = events.flatMap(event => {
    const destinations = event.albums.map(album => {
      const name = [event.name, album.title, album.sectionName].join(' ').toLowerCase();
      return { ...album, section: album.needsReview ? null : album.sectionId,
        exactAlbum: Boolean(search && normalizeTitle(album.title) === search),
        score: terms.filter(term => name.includes(term)).length };
    }).sort(byAlbum);
    if (!destinations.length) return [];

    const { score, exactAlbum } = destinations[0];
    const albums = destinations.map(({ score, exactAlbum, ...album }) => album);
    // Each asset is an independently confirmed archive. Multiple albums on
    // this event may share that archive; another asset keeps its own card.
    return (event.reports || []).filter(report => report.id).map(report => ({
      article: { ...report, eventId: event.id, link: publicArticleUrl(report.url || ''),
        meta: [report.channel, report.publishedAt].filter(Boolean).join(' · ') },
      albums,
      exact: Boolean(search && normalizeTitle(report.title) === search),
      exactAlbum,
      score,
    }));
  });
  results.sort((a, b) => Number(b.exact) - Number(a.exact) ||
    matchPriority(b.article) - matchPriority(a.article) || byAlbum(a, b));

  // Show the best edition of each public URL first. A missing or rejected URL
  // cannot identify a shared source. Keep every asset and its own destinations.
  const seen = new Set();
  const first = [], editions = [];
  for (const hit of results) {
    const { link } = hit.article;
    if (link && seen.has(link)) editions.push({ ...hit, additionalEdition: true });
    else {
      first.push(hit);
      if (link) seen.add(link);
    }
  }
  // A repost and the corresponding official article can have distinct URLs.
  // Keep the original in the initial cards when the evidence is just as strong.
  const originals = first.filter(({ article }) => article.channel === '公众号');
  const previews = first.filter(hit => {
    const { article } = hit;
    if (article.channel !== '其他' || !article.title || !article.link) return true;
    const sameStory = originals.some(({ article: other }) => other.eventId === article.eventId &&
      normalizeTitle(other.title) === normalizeTitle(article.title) && matchPriority(other) >= matchPriority(article));
    if (!sameStory) return true;
    editions.push({ ...hit, additionalEdition: true });
    return false;
  });
  return previews.concat(editions);
}
