export function wechatSampleReference({ sourceUrl, title, author } = {}) {
  if (typeof sourceUrl !== 'string' || sourceUrl.length > 2048) return null;
  try {
    const url = new URL(sourceUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.host !== 'mp.weixin.qq.com' ||
      url.username || url.password || !/^\/s(?:\/|$)/.test(url.pathname)) return null;
    url.hash = '';
    return { sourceUrl: url.href, title: String(title || '').slice(0, 200), author: String(author || '').slice(0, 120) };
  } catch {
    return null;
  }
}

export function layoutSampleReferences(doc, sourceDocument, blocksById) {
  const references = new Map();
  const add = candidate => {
    const sample = candidate && wechatSampleReference(candidate);
    if (sample && !references.has(sample.sourceUrl)) references.set(sample.sourceUrl, sample);
  };
  add(sourceDocument?.layoutSample);
  for (const block of doc) {
    add(block.sampleReference);
    const style = block.galleryTemplate || (block.blockId && blocksById[block.blockId]);
    if (style?.sourceUrl) add({ sourceUrl: style.sourceUrl, title: style.sourceTitle || style.name, author: style.sourceAccount });
  }
  return [...references.values()];
}
