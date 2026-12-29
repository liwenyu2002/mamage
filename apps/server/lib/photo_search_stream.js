const { once } = require('node:events');

function responseEnded(res) {
  return res.closed || res.destroyed || res.writableEnded;
}

function createPhotoSearchStream(res) {
  const controller = new AbortController();
  let heartbeat;
  const abort = () => {
    clearInterval(heartbeat);
    controller.abort();
  };
  function isClosed() {
    if (responseEnded(res)) abort();
    return controller.signal.aborted;
  }
  const stream = { signal: controller.signal, send, endSnapshot, end, dispose };
  if (isClosed()) return stream;
  res.on('close', abort);
  res.on('error', abort);
  res.on('finish', abort);
  res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  if (isClosed()) return stream;
  heartbeat = setInterval(() => {
    if (isClosed() || res.writableNeedDrain) return;
    try { res.write('{"type":"heartbeat"}\n'); } catch { abort(); }
  }, 15000);
  heartbeat.unref?.();

  async function send(event) {
    if (isClosed()) throw controller.signal.reason;
    const writable = res.write(JSON.stringify(event) + '\n');
    if (isClosed()) throw controller.signal.reason;
    if (!writable) await once(res, 'drain', { signal: controller.signal });
  }

  function end(data) {
    if (isClosed()) return;
    res.end(data);
    abort();
  }

  function endSnapshot({ list, ...metadata }) {
    if (isClosed()) throw controller.signal.reason;
    const frames = [];
    for (let start = 0; start < list.length;) {
      const end = start + (start ? 64 : 8);
      frames.push(JSON.stringify({ type: 'results', data: { ...metadata, total: null, hasMore: null, list: list.slice(start, end) } }));
      start = end;
    }
    frames.push(JSON.stringify({ type: 'complete', data: metadata }));
    // A refresh is consumed as a single page. No I/O or permission gap between frames.
    end(frames.join('\n') + '\n');
  }

  function dispose() {
    res.off('close', abort);
    res.off('error', abort);
    res.off('finish', abort);
    abort();
  }

  return stream;
}

module.exports = { createPhotoSearchStream, responseEnded };
