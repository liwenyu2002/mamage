module.exports = function serveMedia(route, media, contentType) {
  const headers = { 'Accept-Ranges': 'bytes' };
  const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
  if (!range) return route.fulfill({ contentType, headers, body: media });
  const start = Number(range[1]), end = Math.min(media.length - 1, range[2] ? Number(range[2]) : media.length - 1);
  if (end < start) return route.fulfill({ status: 416, headers: { ...headers, 'Content-Range': 'bytes */' + media.length } });
  return route.fulfill({ status: 206, contentType, headers: { ...headers, 'Content-Range': 'bytes ' + start + '-' + end + '/' + media.length },
    body: media.subarray(start, end + 1) });
};
