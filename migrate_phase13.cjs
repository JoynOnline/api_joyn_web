// Unique location names per business, plus a one-time backfill of the locations
// items already use. Run before deploying the matching backend code.
const pg = require('pg');
require('dotenv').config();

const { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME } = process.env;
if (!DB_HOST || !DB_USER || !DB_NAME) {
  console.error('Set DB_HOST, DB_USER and DB_NAME first.');
  process.exit(1);
}

async function run() {
  const client = new pg.Client({
    host: DB_HOST,
    port: parseInt(DB_PORT || '5432', 10),
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
  });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE locations IN SHARE ROW EXCLUSIVE MODE');

    // The index means this already ran. Repeating the backfill would bring back locations users deleted.
    const existing = await client.query("SELECT to_regclass('uq_locations_business_name') AS index_name");
    if (existing.rows[0].index_name) {
      await client.query('COMMIT');
      console.log('Already applied; nothing to do.');
      return;
    }

    // The index cannot be created while duplicates exist: keep the oldest of each.
    const removed = await client.query(`
      DELETE FROM locations WHERE id IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY business_id, LOWER(TRIM(name)) ORDER BY created_at, id
          ) AS rn
          FROM locations
        ) ranked
        WHERE rn > 1
      )`);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_locations_business_name
      ON locations (business_id, LOWER(TRIM(name)))`);

    // This used to run on every GET /locations, which brought deleted locations back.
    const added = await client.query(`
      INSERT INTO locations (business_id, name)
      SELECT DISTINCT ON (i.business_id, LOWER(TRIM(i.location))) i.business_id, TRIM(i.location)
      FROM items i
      WHERE TRIM(i.location) <> ''
        AND COALESCE(to_jsonb(i)->>'is_deleted', '0') NOT IN ('1', 'true')
      ORDER BY i.business_id, LOWER(TRIM(i.location)), i.created_at
      ON CONFLICT (business_id, LOWER(TRIM(name))) DO NOTHING`);

    await client.query('COMMIT');
    console.log(`Done. Duplicate locations removed: ${removed.rowCount}, locations added from items: ${added.rowCount}`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

run().catch((error) => {
  console.error('Migration failed:', error.message);
  process.exit(1);
});
