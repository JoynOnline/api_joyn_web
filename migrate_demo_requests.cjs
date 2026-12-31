// Migration: create demo_requests (submissions from the "Book FREE Demo" popup).
// Idempotent and safe to re-run.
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
    await client.query(`
      CREATE TABLE IF NOT EXISTS demo_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        reference_id VARCHAR(40) UNIQUE,
        mobile VARCHAR(10),
        city VARCHAR(80),
        annual_turnover VARCHAR(40),
        employees VARCHAR(20),
        daily_transactions VARCHAR(20),
        page VARCHAR(300),
        ip_address VARCHAR(64),
        email_sent BOOLEAN,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await client.query('COMMIT');
    console.log('demo_requests migration complete');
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
