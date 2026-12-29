function createPhotoSearchStream(res) {
  const controller = new AbortController();
  let heartbeat;
  const abort = () => {
    clearInterval(heartbeat);
    controller.abort();
  };
  function isClosed() {
    if (res.destroyed || res.writableEnded) abort();
    return controller.signal.aborted;
  }
  res.on('close', abort);
  res.on('error', abort);
  res.on('finish', abort);
  res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  heartbeat = setInterval(() => {
    if (isClosed() || res.writableNeedDrain) return;
    try { res.write('{"type":"heartbeat"}\n'); } catch { abort(); }
  }, 15000);
  heartbeat.unref?.();

  async function send(event) {
    if (isClosed()) throw controller.signal.reason;
    if (res.write(JSON.stringify(event) + '\n')) return;
    await new Promise((resolve, reject) => {
      const done = () => { cleanup(); resolve(); };
      const cancelled = () => { cleanup(); reject(controller.signal.reason); };
      const cleanup = () => { res.off('drain', done); controller.signal.removeEventListener('abort', cancelled); };
      res.once('drain', done);
      controller.signal.addEventListener('abort', cancelled, { once: true });
      if (controller.signal.aborted) cancelled();
    });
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

  return { signal: controller.signal, send, endSnapshot, end, dispose };
}

module.exports = { createPhotoSearchStream };
