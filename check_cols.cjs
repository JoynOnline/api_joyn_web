
const { Pool } = require('pg');
const { getDbConfig } = require('./db_config.cjs');
const pool = new Pool({
    ...getDbConfig(),
    ssl: false
});

async function run() {
    const res = await pool.query(`
        SELECT column_name, data_type, is_nullable 
        FROM information_schema.columns 
        WHERE table_name = 'activity_logs' 
        ORDER BY ordinal_position;
    `);
    console.log('activity_logs columns:', JSON.stringify(res.rows, null, 2));
    process.exit(0);
}
run();
