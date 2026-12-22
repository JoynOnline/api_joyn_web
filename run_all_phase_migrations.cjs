const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const phaseMigrations = fs.readdirSync(__dirname)
  .map((file) => {
    const match = /^migrate_phase(\d+)\.cjs$/.exec(file);
    return match ? { file, phase: Number(match[1]) } : null;
  })
  .filter(Boolean)
  .sort((a, b) => a.phase - b.phase);

if (phaseMigrations.length === 0) {
  console.error('No migrate_phase*.cjs files found.');
  process.exitCode = 1;
} else {
  let allSucceeded = true;

  for (const migration of phaseMigrations) {
    console.log(`\nRunning Phase ${migration.phase} migration (${migration.file})...`);

    const result = spawnSync(process.execPath, [path.join(__dirname, migration.file)], {
      cwd: __dirname,
      stdio: 'inherit',
    });

    if (result.error) {
      console.error(`Could not start ${migration.file}:`, result.error);
      process.exitCode = 1;
      allSucceeded = false;
      break;
    }

    if (result.status !== 0) {
      console.error(`${migration.file} failed; stopping further migrations.`);
      process.exitCode = result.status || 1;
      allSucceeded = false;
      break;
    }
  }

  if (allSucceeded) {
    console.log('\nAll phase migrations completed successfully.');
  }
}
