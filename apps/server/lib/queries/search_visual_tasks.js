async function readVisualTaskStatuses(db, keys) {
  const [rows] = await db.query(
    "SELECT dedupe_key, status FROM runtime_tasks WHERE kind = 'person-visual' AND dedupe_key IN (?)",
    [keys]);
  return new Map(rows.map(row => [row.dedupe_key, row.status]));
}

async function countActiveVisualTasks(db) {
  const [[row]] = await db.query(
    "SELECT COUNT(*) AS total FROM runtime_tasks WHERE kind = 'person-visual' AND status IN ('queued', 'running')");
  return Number(row.total);
}

module.exports = { readVisualTaskStatuses, countActiveVisualTasks };
