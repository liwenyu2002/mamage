import { publicArticleUrl } from './utils/activityIntelImport';

const normalizeTitle = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

export default function collectRelatedReports(events, query) {
  const search = normalizeTitle(query);
  const terms = search.split(' ').filter(Boolean).slice(0, 6);
  const results = events.flatMap(event => {
    const destinations = event.albums.map(album => {
      const name = [event.name, album.title, album.sectionName].join(' ').toLowerCase();
      return { ...album, section: album.needsReview ? null : album.sectionId,
        score: terms.filter(term => name.includes(term)).length };
    }).sort((a, b) => b.score - a.score);
    if (!destinations.length) return [];

    const score = destinations[0].score;
    const albums = destinations.map(({ score, ...album }) => album);
    // Each asset is an independently confirmed archive. Multiple albums on
    // this event may share that archive; another asset keeps its own card.
    return (event.reports || []).filter(report => report.id).map(report => ({
      article: { ...report, eventId: event.id, link: publicArticleUrl(report.url || ''),
        meta: [report.channel, report.publishedAt].filter(Boolean).join(' · ') },
      albums,
      exact: Boolean(search && normalizeTitle(report.title) === search),
      score,
    }));
  });
  return results.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score);
}
