// Runs the analytics tests against a FRESH TypeScript build of src/.
//
// PowerShell (from the repository root):
//   node tests\analytics\run-analytics-tests.cjs
//
// Steps:
//   1. Deletes the previous scratch build (never dist/, never a live database).
//   2. Compiles src/ into the OS temp folder with the repository's own TypeScript.
//   3. Runs node --test on the explicit test file, pointed at that build.
// The build is always regenerated, so tests never run against stale compiled code.

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..', '..');
const buildDir = path.join(os.tmpdir(), 'joyn-analytics-build');
const tscBin = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const testFile = path.join(__dirname, 'analytics.test.cjs');

fs.rmSync(buildDir, { recursive: true, force: true });

const build = spawnSync(
  process.execPath,
  [tscBin, '-p', path.join(root, 'tsconfig.json'), '--outDir', buildDir],
  { cwd: root, stdio: 'inherit' }
);
if (build.status !== 0) {
  console.error('TypeScript build failed; tests not run.');
  process.exit(build.status ?? 1);
}

const tests = spawnSync(process.execPath, ['--test', testFile], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    ANALYTICS_BUILD_DIR: buildDir,
    // The compiled build lives outside the repo, so it resolves dependencies from here.
    NODE_PATH: path.join(root, 'node_modules'),
  },
});
process.exit(tests.status ?? 1);
