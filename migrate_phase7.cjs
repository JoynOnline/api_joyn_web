
    const { Pool } = require('pg');
    const { getDbConfig } = require('./db_config.cjs');
    const pool = new Pool({
        ...getDbConfig(),
        ssl: false
    });

    async function run() {
        try {
            console.log(`Connecting to PostgreSQL 16 on ${process.env.DB_HOST} for Phase 7 migration...`);
            await pool.query(`
-- 1. ADD DELTA SYNC TRACKING TO ITEMS
ALTER TABLE items ADD COLUMN IF NOT EXISTS server_version BIGINT DEFAULT 1;
ALTER TABLE items ADD COLUMN IF NOT EXISTS is_deleted INT DEFAULT 0;
ALTER TABLE items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- 2. ADD DELTA SYNC TRACKING TO PARTIES
ALTER TABLE parties ADD COLUMN IF NOT EXISTS server_version BIGINT DEFAULT 1;
ALTER TABLE parties ADD COLUMN IF NOT EXISTS is_deleted INT DEFAULT 0;
ALTER TABLE parties ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- 3. ADD DELTA SYNC TRACKING TO SALES ORDERS
ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS server_version BIGINT DEFAULT 1;
ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS is_deleted INT DEFAULT 0;
ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- 4. ADD DELTA SYNC TRACKING TO PURCHASE ORDERS
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS server_version BIGINT DEFAULT 1;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS is_deleted INT DEFAULT 0;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- 5. ADD DELTA SYNC TRACKING TO PAYMENTS
ALTER TABLE payments ADD COLUMN IF NOT EXISTS server_version BIGINT DEFAULT 1;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS is_deleted INT DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- 6. ADD DELTA SYNC TRACKING TO EXPENSES
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS server_version BIGINT DEFAULT 1;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS is_deleted INT DEFAULT 0;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

-- 7. CLOUD BACKUPS TABLE FOR ENTERPRISE RESTORE & SNAPSHOTS
CREATE TABLE IF NOT EXISTS cloud_backups (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id UUID NOT NULL REFERENCES business_profile(id) ON DELETE CASCADE,
    backup_name VARCHAR(150) NOT NULL,
    file_size_bytes BIGINT NOT NULL,
    record_count INT DEFAULT 0,
    storage_path TEXT,
    backup_data JSONB,
    device_name VARCHAR(100),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_backups_business ON cloud_backups(business_id, created_at DESC);
`);
            console.log('Phase 7 Migration successful: sync columns and cloud_backups table ready!');
            process.exit(0);
        } catch (err) {
            console.error('Phase 7 Migration failed:', err);
            process.exit(1);
        }
    }
    run();
    