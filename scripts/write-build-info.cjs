// Writes dist/build-info.json after `tsc`. The health endpoint reports this buildId,
// which proves which compiled code the live (Passenger) process is running.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dist = path.join(__dirname, '..', 'dist');
const hash = crypto.createHash('sha256');
(function walk(dir) {
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p);
    else if (name.endsWith('.js')) { hash.update(path.relative(dist, p)); hash.update(fs.readFileSync(p)); }
  }
})(dist);
const builtAt = new Date().toISOString();
const buildId = builtAt.replace(/[-:]/g, '').slice(0, 13) + '-' + hash.digest('hex').slice(0, 10);
fs.writeFileSync(path.join(dist, 'build-info.json'), JSON.stringify({ buildId, builtAt }, null, 2) + '\n');
console.log('build-info:', buildId);
