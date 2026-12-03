const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { pool } = require('../db');
const { buildSearchTelemetryExport } = require('../lib/search_telemetry_export');

async function main() {
  if (process.env.DB_HOST !== '127.0.0.1' || !process.env.DB_NAME?.endsWith('_workspace_test')) {
    throw Error('Run against the isolated workspace test database');
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const fixtures = [
      {project:1, total:0, plan:null},
      {total:0, plan:{scopeType:'folder',analysisPending:true}},
      {total:5, plan:{scopeType:'folder',visual:{pending:4}}},
      {total:0, plan:{scopeType:'folder',visual:{pending:0}}},
      {total:null, plan:null, error:'SEARCH_FAILED'},
      {total:4, plan:{scopeType:'workspace'}},
      {total:3, plan:{scopeType:'folder'}, unit:8},
      {total:0, plan:{scopeType:'folder'}, org:8},
      {total:0, plan:{scopeType:'folder'}, expired:true},
    ];
    const now = Date.now();
    for (const row of fixtures) {
      await conn.query(`INSERT INTO photo_search_events (event_id,organization_id,unit_id,project_id,query_text,
        result_count,duration_ms,query_plan,error_code,created_at,expires_at) VALUES (?,?,?,?,?,?,100,?,?,UTC_TIMESTAMP(3),?)`,
      [randomUUID(), row.org || 7, row.unit || 9, row.project || null, 'test query', row.total,
        row.plan && JSON.stringify(row.plan), row.error || null, new Date(now + (row.expired ? -86400000 : 86400000))]);
    }
    const query = buildSearchTelemetryExport({organizationId:7,unitId:9,overview:true});
    const [rows] = await conn.query(query.sql, query.params);
    assert.deepEqual(rows.map(row => [row.scopeType,row.requests,row.knownTotals,row.zeroResults,row.zeroWithPendingWork,
      row.resultsWithPendingVisual,row.visualReports,row.errors]), [
      ['album',1,1,1,0,0,0,0], ['folder',3,3,2,1,1,2,0], ['unknown',1,0,0,0,0,0,1], ['workspace',1,1,0,0,0,0,0],
    ]);
    console.log('Search overview: scope, unknown totals, partial results, filters and legacy coverage passed');
  } finally {
    await conn.rollback();
    conn.release();
    await pool.end();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
