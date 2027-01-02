const pg = require('pg');
const { getDbConfig } = require('./db_config.cjs');

const dbConfig = getDbConfig();

if (dbConfig.database !== 'joynonli1_UAT') {
  throw new Error(
    `Migration blocked! Expected UAT database, got: ${dbConfig.database}`
  );
}

const pool = new pg.Pool({
  ...dbConfig,
  max: 2,
});

const columns = [
  'gclid',
  'gbraid',
  'wbraid',
  'fbclid',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'landing_page',
];

async function run() {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const currentDb = await client.query('SELECT current_database()');
    if (currentDb.rows[0].current_database !== 'joynonli1_UAT') {
      throw new Error('Connected database is not UAT. Migration blocked.');
    }

    for (const column of columns) {
      await client.query(
        `ALTER TABLE public.users ADD COLUMN IF NOT EXISTS "${column}" TEXT`
      );
    }

    await client.query('COMMIT');

    console.log('UAT attribution migration completed successfully.');
    console.log('Added/verified columns:', columns.join(', '));
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Migration failed:', error.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

run();
