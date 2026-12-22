
const { Pool } = require('pg');
const { getDbConfig } = require('./db_config.cjs');
const pool = new Pool(getDbConfig());
async function check() {
  const r = await pool.query("SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name IN ('activity_logs', 'barcode_settings', 'business_profile', 'expenses') ORDER BY table_name, ordinal_position");
  console.log(JSON.stringify(r.rows, null, 2));
  process.exit(0);
}
check();
