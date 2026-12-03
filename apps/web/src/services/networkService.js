// Share links stay on the current intranet origin. No public-domain fallback or token handoff.
export function publicEntryUrl() {
  return window.location.origin;
}

export function publicShareUrl(share) {
  const data = share?.data || {};
  const code = share?.code || share?.shareCode || data.code || data.shareCode;
  const origin = publicEntryUrl();
  if (code) return origin + '/share/' + encodeURIComponent(code);
  const raw = share?.url || share?.shareUrl || data.url || data.shareUrl;
  if (!raw) return '';
  try {
    const url = new URL(raw, origin);
    const match = url.pathname.match(/(?:^|\/)(?:api\/)?share\/([A-Za-z0-9_-]+)\/?$/);
    if (match) return origin + '/share/' + match[1];
    return url.origin === origin ? url.href : '';
  } catch { return ''; }
}
