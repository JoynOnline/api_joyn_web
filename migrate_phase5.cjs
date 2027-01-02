
    const { Pool } = require('pg');
    const { getDbConfig } = require('./db_config.cjs');
    const pool = new Pool({
        ...getDbConfig(),
        ssl: false
    });

    async function run() {
        try {
            console.log(`Connecting to PostgreSQL 16 on ${process.env.DB_HOST}...`);
            await pool.query(`
-- 1. ROLES TABLE
CREATE TABLE IF NOT EXISTS roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id UUID NOT NULL REFERENCES business_profile(id) ON DELETE CASCADE,
    name VARCHAR(50) NOT NULL,
    access_sales BOOLEAN DEFAULT FALSE,
    access_purchase BOOLEAN DEFAULT FALSE,
    access_inventory BOOLEAN DEFAULT FALSE,
    access_reports BOOLEAN DEFAULT FALSE,
    access_admin BOOLEAN DEFAULT FALSE,
    access_party_details BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 2. TEAM MEMBERS TABLE
CREATE TABLE IF NOT EXISTS team_members (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id UUID NOT NULL REFERENCES business_profile(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    name VARCHAR(100) NOT NULL,
    phone VARCHAR(15) NOT NULL,
    email VARCHAR(150),
    role_id UUID REFERENCES roles(id) ON DELETE SET NULL,
    is_active BOOLEAN DEFAULT TRUE,
    photo_url TEXT,
    last_login_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- 3. ACTIVITY LOGS TABLE
CREATE TABLE IF NOT EXISTS activity_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id UUID NOT NULL REFERENCES business_profile(id) ON DELETE CASCADE,
    member_id UUID REFERENCES team_members(id) ON DELETE SET NULL,
    member_name VARCHAR(100) NOT NULL,
    activity_type VARCHAR(50) NOT NULL,
    title VARCHAR(255) NOT NULL,
    subtitle TEXT,
    amount NUMERIC(12, 2),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Databases built from schema.sql already have activity_logs without these columns.
ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS member_id UUID REFERENCES team_members(id) ON DELETE SET NULL;
ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS member_name VARCHAR(100);
ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS activity_type VARCHAR(50);
ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS title VARCHAR(255);
ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS subtitle TEXT;
ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2);

CREATE INDEX IF NOT EXISTS idx_team_members_phone ON team_members(phone);
CREATE INDEX IF NOT EXISTS idx_team_members_biz ON team_members(business_id);
CREATE INDEX IF NOT EXISTS idx_activity_logs_biz_member ON activity_logs(business_id, member_id, created_at DESC);
`);
            console.log('Migration successful: roles, team_members, activity_logs created!');
            process.exit(0);
        } catch (err) {
            console.error('Migration failed:', err);
            process.exit(1);
        }
    }
    run();
    