// Keep input order when several independent reads or uploads are in flight.
export async function mapConcurrent(items, limit, map, signal) {
  const queue = Array.from(items || []);
  const results = new Array(queue.length);
  let next = 0, failed = false;
  async function run() {
    while (!failed && next < queue.length) {
      if (signal?.aborted) throw signal.reason || new Error('操作已取消');
      const index = next++;
      try { results[index] = await map(queue[index], index); }
      catch (error) { failed = true; throw error; }
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(queue.length, Math.max(1, limit)) }, run));
  const failure = workers.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results;
}
