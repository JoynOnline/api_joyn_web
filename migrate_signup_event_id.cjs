// Migration: add users.signup_event_id (UUID) for Meta Conversions API deduplication.
// Idempotent and safe to re-run. Existing users keep NULL (they are never "new signups").
const pg = require('pg');
const { getDbConfig } = require('./db_config.cjs');

const pool = new pg.Pool({
  ...getDbConfig(),
  max: 2,
});

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_event_id UUID`);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_signup_event_id
      ON users(signup_event_id) WHERE signup_event_id IS NOT NULL
    `);
    // ON CONFLICT (phone_number) requires a unique constraint/index on phone_number.
    const uq = await client.query(`
      SELECT 1 FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
      WHERE c.relname = 'users' AND a.attname = 'phone_number'
        AND i.indisunique AND i.indnatts = 1 AND i.indpred IS NULL
    `);
    if (uq.rowCount === 0) {
      throw new Error('users.phone_number has no plain UNIQUE index; ON CONFLICT (phone_number) would fail. Resolve duplicates and add one first.');
    }
    await client.query('COMMIT');
    console.log('signup_event_id migration complete');
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('Migration failed:', e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}
run();
