async function withTransaction(pool, write) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await write(conn);
    await conn.commit();
    return result;
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally { conn.release(); }
}

module.exports = { withTransaction };
