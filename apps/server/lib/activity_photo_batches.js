const { availableParallelism, totalmem } = require('node:os');

// SIFT indexes and decoded images live in the Python child. Share the same
// process budget across album reads, reverse lookup and news discovery.
const memory = process.constrainedMemory?.() || totalmem();
const lanes = availableParallelism() > 1 && memory >= 2 * 1024 ** 3 ? 2 : 1;

function createComparisonQueue(limit) {
  let available = limit;
  const waiting = new Set();
  return async function run(compare, signal) {
    signal?.throwIfAborted();
    if (available) available--;
    else {
      const slot = Promise.withResolvers();
      const cancel = () => { if (waiting.delete(slot)) slot.reject(signal.reason); };
      waiting.add(slot);
      signal?.addEventListener('abort', cancel, { once: true });
      try { await slot.promise; }
      finally { signal?.removeEventListener('abort', cancel); }
    }
    try {
      signal?.throwIfAborted();
      return await compare();
    } finally {
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next.resolve();
      } else available++;
    }
  };
}

module.exports = { createComparisonQueue, lanes, withComparisonSlot: createComparisonQueue(lanes) };
