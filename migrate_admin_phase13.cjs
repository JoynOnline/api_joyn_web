// Phase 13: super admin panel support. Safe to run more than once.
//   node migrate_admin_phase13.cjs
const pg = require('pg');
require('dotenv').config();

const pool = new pg.Pool({
  host: process.env.DB_HOST,
  port: parseInt(process.env.DB_PORT || '5432', 10),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  max: 2,
});

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Blocking a business (checked in rbac.middleware.ts on every app request)
    await client.query(`
      ALTER TABLE business_profile ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT FALSE;
      ALTER TABLE business_profile ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMP WITH TIME ZONE;
      CREATE INDEX IF NOT EXISTS idx_business_created ON business_profile(created_at DESC);
    `);

    // Every admin action
    await client.query(`
      CREATE TABLE IF NOT EXISTS admin_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        admin_email VARCHAR(150) NOT NULL,
        action VARCHAR(80) NOT NULL,
        target VARCHAR(200),
        target_id UUID,
        ip VARCHAR(64),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs(created_at DESC);
    `);

    await client.query('COMMIT');
    console.log('Phase 13 migration done.');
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
