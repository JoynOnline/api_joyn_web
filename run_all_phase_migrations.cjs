// Runs every migrate_*.cjs file once per database, in order, and records it in schema_migrations.
//   npm run db:migrate:phases
// The deploy workflows run this before restarting the app. A failure exits non-zero and stops the deploy.
// Never edit a migration that has already been applied; add a new migrate_*.cjs file instead.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const { getDbConfig } = require('./db_config.cjs');

const UAT_DATABASE = 'joynonli1_UAT';
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];
const LOCK_ID = 727001; // Any fixed number: stops two deploys migrating the same database at once.

// Some migrations are restricted to one environment; skip them elsewhere instead of failing the run.
function skipReason(file, { host, database }) {
  if (file.endsWith('_uat.cjs') && database !== UAT_DATABASE) {
    return `only runs on ${UAT_DATABASE}`;
  }
  if (file === 'migrate_analytics_tracking_v1.cjs' && !LOCAL_HOSTS.includes(host)) {
    return 'needs explicit approval outside local; run it directly';
  }
  return null;
}

// Numbered phases first, in order, then the rest by name.
function listMigrations() {
  return fs.readdirSync(__dirname)
    .filter((file) => /^migrate_.+\.cjs$/.test(file))
    .map((file) => {
      const match = /^migrate_phase(\d+)\.cjs$/.exec(file);
      return { file, phase: match ? Number(match[1]) : Number.MAX_SAFE_INTEGER };
    })
    .sort((a, b) => a.phase - b.phase || a.file.localeCompare(b.file))
    .map(({ file }) => file);
}

async function run() {
  const files = listMigrations();
  if (files.length === 0) throw new Error('No migrate_*.cjs files found.');

  const dbConfig = getDbConfig();
  console.log(`Target database: ${dbConfig.database} on ${dbConfig.host}`);

  const client = new Client({ ...dbConfig, keepAlive: true });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
    const { rows } = await client.query('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((row) => row.name));
    let ran = 0;

    for (const file of files) {
      if (applied.has(file)) continue;

      const reason = skipReason(file, dbConfig);
      if (reason) {
        console.log(`\nSkipping ${file}: ${reason}.`);
        continue;
      }

      console.log(`\nRunning ${file}...`);
      // stdin is ignored because the deploy feeds its own script through stdin over SSH.
      const result = spawnSync(process.execPath, [path.join(__dirname, file)], {
        cwd: __dirname,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`${file} failed; later migrations were not run.`);

      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      ran++;
    }

    console.log(`\nMigrations complete: ${ran} applied now, ${files.filter((f) => applied.has(f)).length} already applied.`);
  } finally {
    await client.end(); // Also releases the lock.
  }
}

run().catch((error) => {
  console.error('Migration run failed:', error.message);
  process.exitCode = 1;
});
