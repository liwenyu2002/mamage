const crypto = require('node:crypto');

// Named locks belong to the session. A lost reply can leave the lock held.
async function discard(connection) {
  try { await connection.destroy?.(); } catch { /* Never return an uncertain session to the pool. */ }
}

async function recycle(connection) {
  try { await connection.release(); } catch { await discard(connection); }
}

async function acquireJobLock(pool, resource, waitSeconds = 0) {
  const name = crypto.createHash('sha256').update(resource).digest('hex');
  const connection = await pool.getConnection();
  try {
    const [[row]] = await connection.query('SELECT GET_LOCK(?, ?) AS acquired', [name, waitSeconds]);
    if (Number(row?.acquired) !== 1) {
      if (row?.acquired === 0 || row?.acquired === '0') await recycle(connection);
      else await discard(connection);
      return null;
    }
  } catch (error) { await discard(connection); throw error; }

  let releasing;
  async function unlock() {
    try {
      const [[row]] = await connection.query('SELECT RELEASE_LOCK(?) AS released', [name]);
      // Release-only adapters may omit the result field. Require confirmation from mysql2.
      if (!connection.destroy && row?.released === undefined) return recycle(connection);
      if (Number(row?.released) !== 1) return discard(connection);
    } catch { return discard(connection); }
    await recycle(connection);
  }

  return {
    connection,
    async assertOwned() {
      if (!releasing) {
        const [[row]] = await connection.query('SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS owned', [name]);
        if (!releasing && Number(row?.owned) === 1) return;
      }
      throw Object.assign(new Error('JOB_LOCK_LOST'), { code: 'JOB_LOCK_LOST' });
    },
    release() { return releasing ??= unlock(); },
  };
}

module.exports = { acquireJobLock };
