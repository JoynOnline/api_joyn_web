
    const { Pool } = require('pg');
    const { getDbConfig } = require('./db_config.cjs');
    const pool = new Pool({
        ...getDbConfig(),
        ssl: false
    });

    async function run() {
        try {
            console.log(`Connecting to PostgreSQL 16 on ${process.env.DB_HOST} for Phase 6 migration...`);
            await pool.query(`
-- 1. EXPENSES TABLE FOR FINANCIAL ACCOUNTING & P&L
CREATE TABLE IF NOT EXISTS expenses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id UUID NOT NULL REFERENCES business_profile(id) ON DELETE CASCADE,
    expense_category VARCHAR(100) NOT NULL,
    expense_type VARCHAR(20) DEFAULT 'Indirect',
    amount NUMERIC(12, 2) NOT NULL,
    payment_mode VARCHAR(30) DEFAULT 'CASH',
    notes TEXT,
    expense_date DATE DEFAULT CURRENT_DATE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_expenses_biz_date ON expenses(business_id, expense_date DESC);
`);
            console.log('Phase 6 Migration successful: expenses table created!');
            process.exit(0);
        } catch (err) {
            console.error('Phase 6 Migration failed:', err);
            process.exit(1);
        }
    }
    run();
    