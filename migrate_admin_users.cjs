// Admin Users page: login history table and the indexes its queries need. Safe to run more than once.
//   node migrate_admin_users.cjs
// Additive only: no existing data is changed. Run it BEFORE deploying the code that uses it.
const pg = require('pg');
const { getDbConfig } = require('./db_config.cjs');

const pool = new pg.Pool({ ...getDbConfig(), max: 2 });

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_login_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        method VARCHAR(20) NOT NULL,
        success BOOLEAN NOT NULL,
        failure_reason VARCHAR(120),
        ip VARCHAR(64),
        user_agent TEXT,
        device VARCHAR(30),
        platform VARCHAR(20),
        os VARCHAR(40),
        browser VARCHAR(40),
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      -- Already on UAT and main (scripts/fix-uat-activity-logs.sql); missing on databases built from schema.sql.
      ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS activity_type VARCHAR;
      ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS title VARCHAR;
      CREATE INDEX IF NOT EXISTS idx_user_login_events_user ON user_login_events(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activity_logs_user ON activity_logs(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at DESC);
    `);
    await client.query('COMMIT');
    console.log('Admin users migration done.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Migration failed:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

run();
