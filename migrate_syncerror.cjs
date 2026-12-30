// Sync error response log. Safe to run more than once.
//   node migrate_syncerror.cjs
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
      CREATE TABLE IF NOT EXISTS syncerror (
        id BIGSERIAL PRIMARY KEY,
        user_id TEXT,
        business_id TEXT,
        endpoint VARCHAR(120) NOT NULL,
        status_code SMALLINT NOT NULL,
        response JSONB NOT NULL,
        ip VARCHAR(64),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_syncerror_created_at ON syncerror(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_syncerror_business_id ON syncerror(business_id);
    `);
    await client.query('COMMIT');
    console.log('syncerror migration complete');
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