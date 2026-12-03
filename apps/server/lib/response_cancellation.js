// Stop upstream work when the client disconnects before receiving a response.
function responseCancellation(res) {
  const controller = new AbortController();
  const disconnect = () => { if (!res.writableFinished) controller.abort(); };
  res.once('close', disconnect);
  if (res.destroyed) disconnect();
  return { signal: controller.signal, dispose: () => res.off('close', disconnect) };
}

module.exports = { responseCancellation };
