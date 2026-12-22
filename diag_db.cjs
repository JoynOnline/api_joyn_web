// Diagnostic only. Reads .env and performs read-only database checks.
// Run from the backend root:  node diag_db.cjs
require('dotenv').config();
const pg = require('pg');
const port = parseInt(process.env.DB_PORT || '3306', 10);
console.log('DB_HOST set:', !!process.env.DB_HOST, '| DB_PORT used:', port, '| DB_NAME set:', !!process.env.DB_NAME, '| cwd:', process.cwd());
const pool = new pg.Pool({ host: process.env.DB_HOST || '127.0.0.1', port, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, database: process.env.DB_NAME, max: 1, connectionTimeoutMillis: 5000 });
(async () => {
  try {
    const connection = await pool.query('SELECT current_database() AS database, current_user AS user, version() AS version');
    console.log('Connection: OK');
    console.log('Database:', connection.rows[0].database);
    console.log('User:', connection.rows[0].user);
    console.log('Server:', connection.rows[0].version.slice(0, 40));

    const usersTable = await pool.query("SELECT to_regclass('public.users') AS table_name");
    if (!usersTable.rows[0].table_name) {
      console.error('Missing public.users; verify DB_NAME or apply the application migrations to this database.');
      process.exitCode = 1;
      return;
    }

    const column = await pool.query(
      "SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'signup_event_id'"
    );
    console.log('signup_event_id:', column.rowCount ? `PRESENT (${column.rows[0].data_type})` : 'MISSING');
    const uniqueIndex = await pool.query(
      "SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = 'public.users'::regclass AND a.attname = 'phone_number' AND i.indisunique AND i.indnatts = 1"
    );
    console.log('Unique index on phone_number:', uniqueIndex.rowCount ? 'PRESENT' : 'MISSING');
  } catch (error) {
    console.error('Database diagnostic failed:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
