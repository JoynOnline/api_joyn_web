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

async function run() {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const currentDb = await client.query('SELECT current_database()');
    if (currentDb.rows[0].current_database !== 'joynonli1_UAT') {
      throw new Error('Connected database is not UAT. Migration blocked.');
    }

    // Nullable, no default: existing rows stay NULL, nothing is backfilled.
    await client.query(
      'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS "platform" VARCHAR(10)'
    );

    await client.query('COMMIT');

    console.log('UAT platform migration completed successfully.');
    console.log('Added/verified column: platform VARCHAR(10) NULL');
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
