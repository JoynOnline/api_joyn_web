// Migration v1: analytics device identifiers + event outbox (GA4 Measurement Protocol).
//
// Creates two NEW tables only. Existing tables are not altered.
//   analytics_client_identities : one row per (user, platform); refreshed on every login.
//   analytics_event_outbox      : transactional event queue; event_key is the idempotency key.
//
// Idempotent (IF NOT EXISTS) and wrapped in one transaction.
// Do NOT run against UAT or production without explicit approval.
//
// Rollback (only if no code depends on these tables; pending events would be lost):
//   DROP TABLE IF EXISTS analytics_event_outbox;
//   DROP TABLE IF EXISTS analytics_client_identities;
// Rolling back the code first (hooks removed) and then dropping tables is safe; the reverse
// order makes the business hooks fail their savepoints, which is logged and does not
// break business requests.
const pg = require('pg');
const { getDbConfig } = require('./db_config.cjs');

const pool = new pg.Pool({ ...getDbConfig(), max: 2 });

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const usersPk = await client.query(`
      SELECT 1
        FROM information_schema.columns
       WHERE table_name = 'users' AND column_name = 'id' AND data_type = 'uuid'
    `);
    if (usersPk.rowCount === 0) {
      throw new Error('users.id (uuid) not found; refusing to create analytics tables.');
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS analytics_client_identities (
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        platform VARCHAR(10) NOT NULL CHECK (platform IN ('web', 'android', 'ios')),
        client_id TEXT CHECK (client_id IS NULL OR char_length(client_id) <= 100),
        session_id TEXT CHECK (session_id IS NULL OR char_length(session_id) <= 100),
        app_instance_id TEXT CHECK (app_instance_id IS NULL OR char_length(app_instance_id) <= 100),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, platform)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS analytics_event_outbox (
        id BIGSERIAL PRIMARY KEY,
        event_key TEXT NOT NULL UNIQUE,
        event_name VARCHAR(40) NOT NULL,
        business_id UUID,
        user_id UUID,
        platform VARCHAR(10) CHECK (platform IS NULL OR platform IN ('web', 'android', 'ios')),
        params JSONB NOT NULL DEFAULT '{}'::jsonb,
        status VARCHAR(12) NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_error VARCHAR(120),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        sent_at TIMESTAMPTZ
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_analytics_outbox_due
        ON analytics_event_outbox (next_attempt_at)
        WHERE status = 'pending'
    `);

    await client.query('COMMIT');
    console.log('analytics tracking migration v1 complete');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Migration failed:', e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

run();
