#!/usr/bin/env node
/*
 * Live verification of the running API (through Passenger when pointed at the public URL).
 * Read-only except for the OTP login of the dedicated test accounts below.
 *
 *   node scripts/verify_live.cjs https://api.joynonline.in
 *   node scripts/verify_live.cjs https://api.joynonline.in --new-phone 9XXXXXXXXX
 *
 * Without --new-phone it uses only the Google Play review test account (8287438369, OTP 1234).
 * With --new-phone (a number you own that has NEVER logged in to JOYN) it also tests a real
 * SMS signup: it asks for the SMS OTP twice (first login = new user, second = existing user).
 * Never prints OTPs, tokens or full phone numbers.
 */
const readline = require('readline');

const base = (process.argv[2] || '').replace(/\/+$/, '');
const newPhoneIdx = process.argv.indexOf('--new-phone');
const newPhone = newPhoneIdx > 0 ? String(process.argv[newPhoneIdx + 1] || '').replace(/\D/g, '').slice(-10) : null;
if (!/^https?:\/\//.test(base)) {
  console.error('Usage: node scripts/verify_live.cjs <base-url> [--new-phone 9XXXXXXXXX]');
  process.exit(2);
}

const PLAY_PHONE = '8287438369';
const PLAY_OTP = '1234';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const mask = (p) => '******' + String(p).slice(-4);

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failures++;
}

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(q, (a) => { rl.close(); r(a.trim()); }));
}

async function login(phone, otp) {
  return call('POST', '/api/v1/auth/verify-otp', { phoneNumber: phone, otp });
}

(async () => {
  // 1-3. Health through the live process
  const h = await call('GET', '/api/v1/health');
  const db = h.json && h.json.database;
  check('health endpoint reachable', h.status === 200, `HTTP ${h.status}`);
  check('health status HEALTHY', h.json && h.json.status === 'HEALTHY',
    `status=${h.json && h.json.status} db=${db && db.status} errorCode=${db && db.errorCode}`);
  if (h.json && h.json.runtime) {
    const r = h.json.runtime;
    console.log(`      runtime: buildId=${r.buildId} pid=${r.pid} startedAt=${r.startedAt} underPassenger=${r.underPassenger} envFile=${r.envFile}`);
  } else {
    console.log('      runtime block missing: the live process is NOT running the new build');
  }

  // Passenger may run several processes. With otpStore=memory each has its own OTP store,
  // so an OTP sent via one process cannot be verified by another.
  const pids = new Set();
  let store = null;
  for (let i = 0; i < 8; i++) {
    const x = await call('GET', '/api/v1/health');
    if (x.json && x.json.runtime) { pids.add(x.json.runtime.pid); store = x.json.runtime.otpStore; }
  }
  check('OTP store shared across serving processes', pids.size <= 1 || store === 'redis',
    `processes seen=${pids.size} otpStore=${store}`);

  // 4-5, 8-9. Test account: send + verify twice, same user both times
  const s = await call('POST', '/api/v1/auth/send-otp', { phoneNumber: PLAY_PHONE });
  check('send-otp (test account)', s.status === 200 && s.json && s.json.success === true, `HTTP ${s.status}`);
  check('send-otp does not return the OTP', !(s.json && 'otpForDev' in s.json));

  const a = await login(PLAY_PHONE, PLAY_OTP);
  check('verify-otp (test account) #1', a.status === 200 && a.json && typeof a.json.accessToken === 'string',
    `HTTP ${a.status}${a.json && a.json.message ? ' ' + a.json.message : ''}`);
  const b = await login(PLAY_PHONE, PLAY_OTP);
  check('verify-otp (test account) #2', b.status === 200 && b.json && b.json.success === true, `HTTP ${b.status}`);
  if (a.json && b.json && a.json.user && b.json.user) {
    check('second login is_new_user=false', b.json.is_new_user === false);
    check('second login event_id=null', b.json.event_id === null);
    check('same user id on both logins (no duplicate user)', a.json.user.id === b.json.user.id);
    check('test account has its business', Array.isArray(b.json.businesses) && b.json.businesses.length >= 1,
      `businesses=${b.json.businesses && b.json.businesses.length}`);
  }

  // Production must reject the old universal bypass code for a real-looking number
  const bypass = await login('9000000999', '1234');
  check('universal bypass OTP rejected', bypass.status === 401, `HTTP ${bypass.status}`);

  // 6-9. Optional real signup with a number that has never used JOYN
  if (newPhone) {
    if (newPhone.length !== 10) { check('valid --new-phone', false); }
    else {
      const s1 = await call('POST', '/api/v1/auth/send-otp', { phoneNumber: newPhone });
      check(`send-otp ${mask(newPhone)}`, s1.status === 200 && s1.json && s1.json.success, `HTTP ${s1.status} ${s1.json && s1.json.message}`);
      const otp1 = await ask(`Enter the SMS OTP received on ${mask(newPhone)}: `);
      const n1 = await login(newPhone, otp1);
      check('new user: verify-otp', n1.status === 200, `HTTP ${n1.status}`);
      check('new user: is_new_user=true', n1.json && n1.json.is_new_user === true);
      check('new user: event_id is a UUID', n1.json && UUID_RE.test(String(n1.json.event_id)));

      const s2 = await call('POST', '/api/v1/auth/send-otp', { phoneNumber: newPhone });
      check('send-otp again', s2.status === 200 && s2.json && s2.json.success, `HTTP ${s2.status}`);
      const otp2 = await ask(`Enter the NEW SMS OTP received on ${mask(newPhone)}: `);
      const n2 = await login(newPhone, otp2);
      check('existing user: is_new_user=false', n2.json && n2.json.is_new_user === false);
      check('existing user: event_id=null', n2.json && n2.json.event_id === null);
      check('existing user: same user id (no duplicate)', n1.json && n2.json && n1.json.user && n2.json.user && n1.json.user.id === n2.json.user.id);
    }
  }

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('Verification aborted:', e.message); process.exit(1); });
