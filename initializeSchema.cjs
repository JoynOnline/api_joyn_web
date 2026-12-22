const fs = require('fs/promises');
const path = require('path');
const { Pool } = require('pg');
const { getDbConfig } = require('./db_config.cjs');

async function initializeSchema() {
  const schemaPath = path.join(__dirname, 'src', 'db', 'schema.sql');
  const schema = await fs.readFile(schemaPath, 'utf8');
  const pool = new Pool({ ...getDbConfig(), max: 1 });
  let client;

  try {
    client = await pool.connect();
    await client.query('BEGIN');
    try {
      await client.query(schema);
      await client.query('COMMIT');
      console.log('Database schema initialized successfully.');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Schema rollback failed:', rollbackError);
      }
      throw error;
    }
  } finally {
    if (client) client.release();
    await pool.end();
  }
}

initializeSchema().catch((error) => {
  console.error('Schema initialization failed:', error);
  process.exitCode = 1;
});
