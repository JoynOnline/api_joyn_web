// Creates the admin password hash and the authenticator (2FA) secret for .env
//   node make_admin_credentials.cjs admin@yourdomain.com
// Paste the printed lines into .env on the server, then restart the app.
const crypto = require('crypto');
const readline = require('readline');

const email = (process.argv[2] || '').trim().toLowerCase();
if (!email) { console.error('Usage: node make_admin_credentials.cjs <admin email>'); process.exit(1); }

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
const write = rl._writeToOutput.bind(rl);
rl._writeToOutput = (s) => write(muted ? '' : s);

muted = false;
rl.question('Choose an admin password (min 12 characters): ', (pw) => {
  muted = false;
  rl.close();
  console.log('');
  if (pw.length < 12) { console.error('Password is too short.'); process.exit(1); }

  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32);
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const b of crypto.randomBytes(20)) bits += b.toString(2).padStart(8, '0');
  let secret = '';
  for (let i = 0; i < bits.length; i += 5) secret += A[parseInt(bits.slice(i, i + 5), 2)];

  console.log('ADMIN_EMAIL=' + email);
  console.log('ADMIN_NAME=Admin');
  console.log('ADMIN_PASSWORD_HASH=scrypt:' + salt.toString('hex') + ':' + hash.toString('hex'));
  console.log('ADMIN_TOTP_SECRET=' + secret);
  console.log('ADMIN_JWT_SECRET=' + crypto.randomBytes(48).toString('hex'));
  console.log('\nAdd this to your authenticator app (Google Authenticator, Authy, 1Password):');
  console.log('otpauth://totp/Joyn%20Admin:' + encodeURIComponent(email) + '?secret=' + secret + '&issuer=Joyn%20Admin');
});
muted = true; // hide the password while typing
