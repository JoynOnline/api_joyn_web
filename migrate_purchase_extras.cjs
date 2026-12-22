/* Purchase module upgrade: stores the extra fields the Android/web "New Purchase" screen sends.
   Safe to run more than once. Usage:  node migrate_purchase_extras.cjs   (reads DB_* from .env) */
const pg = require('pg');
const { getDbConfig } = require('./db_config.cjs');

const pool = new pg.Pool({
  ...getDbConfig(),
  max: 2,
});

(async () => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`
      ALTER TABLE purchase_orders
        ADD COLUMN IF NOT EXISTS payment_type          VARCHAR(30)  DEFAULT 'Cash',
        ADD COLUMN IF NOT EXISTS state_of_supply       VARCHAR(80)  DEFAULT '',
        ADD COLUMN IF NOT EXISTS description           TEXT         DEFAULT '',
        ADD COLUMN IF NOT EXISTS terms_and_conditions  TEXT         DEFAULT '',
        ADD COLUMN IF NOT EXISTS tax_mode              VARCHAR(10)  DEFAULT 'excl',
        ADD COLUMN IF NOT EXISTS party_phone           VARCHAR(15)  DEFAULT '',
        ADD COLUMN IF NOT EXISTS is_one_time_supplier  BOOLEAN      DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS paid_amount           NUMERIC(12,2) DEFAULT 0.00,
        ADD COLUMN IF NOT EXISTS updated_at            TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
    `);
    await c.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_purchase_orderno ON purchase_orders(business_id, order_no);');
    await c.query('COMMIT');
    console.log('purchase_orders upgraded: payment_type, state_of_supply, description, terms_and_conditions, tax_mode, party_phone, is_one_time_supplier, paid_amount, updated_at');
  } catch (e) {
    await c.query('ROLLBACK'); console.error('Migration failed:', e.message); process.exitCode = 1;
  } finally { c.release(); await pool.end(); }
})();
