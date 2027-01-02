// Phase 13: inventory item photos. Safe to run more than once.
//   node migrate_phase13.cjs
const { Pool } = require('pg');
const { getDbConfig } = require('./db_config.cjs');

const pool = new Pool({ ...getDbConfig(), max: 2 });

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE items ADD COLUMN IF NOT EXISTS photo_url TEXT');
    await client.query('COMMIT');
    console.log('Phase 13 migration done: items.photo_url confirmed.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Migration failed:', err);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

run();
