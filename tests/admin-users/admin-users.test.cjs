// Admin Users API tests. No database is used: the pool is replaced with a fake that records queries.
// Run with: node tests\admin-users\run-admin-users-tests.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

// The config module refuses to load without these. No connection is ever opened.
for (const k of ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME']) process.env[k] = 'unused-in-tests';

const BUILD = process.env.ADMIN_USERS_BUILD_DIR || path.join(os.tmpdir(), 'joyn-admin-users-build');
const connection = require(path.join(BUILD, 'db', 'connection.js'));
const users = require(path.join(BUILD, 'controllers', 'admin_users.controller.js'));
const logins = require(path.join(BUILD, 'services', 'login_events.service.js'));

const ID = '11111111-1111-4111-8111-111111111111';
const uuid = (n) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;

function fakePool(rowsFor) {
  const calls = [];
  connection.getDbPool = () => ({
    query: async (sql, params) => { calls.push({ sql, params }); return { rows: rowsFor(sql, params) || [] }; },
  });
  return calls;
}
function fakeReply() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
  };
}
async function call(handler, { query = {}, params = {} } = {}) {
  const reply = fakeReply();
  await handler({ query, params }, reply);
  return reply;
}

// --------------------------------------------------------------------------- list filters
test('list: no filters gives no WHERE and the default sort', () => {
  const q = users.buildUserListQuery({});
  assert.equal(q.where, '');
  assert.deepEqual(q.params, []);
  assert.match(q.orderBy, /u\.created_at DESC NULLS LAST, u\.id/);
  assert.equal(q.limit, 20);
});

test('list: user input is always a bound parameter', () => {
  const evil = "x'; DROP TABLE users; --";
  const q = users.buildUserListQuery({ q: evil });
  assert.ok(!q.where.includes('DROP'));
  assert.deepEqual(q.params, [`%${evil}%`]);
});

test('list: LIKE wildcards are escaped', () => {
  assert.deepEqual(users.buildUserListQuery({ q: '50%_a' }).params, ['%50\\%\\_a%']);
});

test('list: a formatted phone number is searched on its digits', () => {
  assert.deepEqual(users.buildUserListQuery({ q: '+91 98125 82105' }).params, ['%9812582105%']);
});

test('list: unknown filter, sort and date values are rejected', () => {
  for (const bad of [
    { sortBy: 'password' }, { sortDir: 'sideways' }, { status: 'blocked' }, { loginMethod: 'apple' },
    { hasBusiness: 'maybe' }, { emailVerified: '1' }, { lastActive: 'yesterday' },
    { registeredFrom: '2026-02-30' }, { registeredTo: '01/02/2026' }, { q: ['a', 'b'] },
  ]) assert.throws(() => users.buildUserListQuery(bad), users.BadRequest, JSON.stringify(bad));
});

test('list: page size is capped at 100', () => {
  assert.equal(users.buildUserListQuery({ limit: '5000' }).limit, 100);
  assert.equal(users.buildUserListQuery({ limit: '-4', page: 'x' }).limit, 1);
  assert.equal(users.buildUserListQuery({ page: '3', limit: '10' }).offset, 20);
});

test('list: a bad filter answers 400 and runs no query', async () => {
  const calls = fakePool(() => []);
  const r = await call(users.listUsersHandler, { query: { sortBy: 'nope' } });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.success, false);
  assert.equal(calls.length, 0);
});

// --------------------------------------------------------------------------- row shape
test('user row: phone account and Google account', () => {
  const base = { id: ID, full_name: 'A', created_at: 'd', last_active: null, is_active: false, businesses: 2 };
  const phone = users.shapeUser({ ...base, phone_number: '9812582105', email: null });
  assert.equal(phone.loginMethod, 'Phone');
  assert.equal(phone.phoneVerified, true);
  assert.equal(phone.emailVerified, false);
  assert.equal(phone.status, 'INACTIVE');
  const google = users.shapeUser({ ...base, phone_number: null, email: 'a@b.c', is_active: true });
  assert.equal(google.loginMethod, 'Google');
  assert.equal(google.phoneVerified, false);
  assert.equal(google.emailVerified, true);
  assert.equal(google.status, 'ACTIVE');
});

// --------------------------------------------------------------------------- N+1
const countFor = async (handler, n, params) => {
  const calls = fakePool((sql) => {
    if (/COUNT\(\*\)::int AS total/.test(sql)) return [{ total: n, active: 0, new_users: 0, today: 0, success: 0, failed: 0 }];
    if (/COUNT\(\*\)::int AS n\b/.test(sql) && !/GROUP BY/.test(sql)) return [{ n }];
    if (/GROUP BY business_id/.test(sql)) return [];
    if (/EXISTS|AS found/.test(sql)) return [{ found: 1 }];
    return Array.from({ length: n }, (_, i) => ({ id: uuid(i), title: 't', type: 'sale' }));
  });
  const r = await call(handler, { params });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  return calls.length;
};
for (const name of ['listUsersHandler', 'getUserHandler', 'listUserBusinessesHandler', 'listUserActivityHandler', 'listUserLoginsHandler']) {
  test(`${name}: same number of queries for 1 row and 100 rows`, async () => {
    const one = await countFor(users[name], 1, { id: ID });
    const many = await countFor(users[name], 100, { id: ID });
    assert.equal(one, many);
    assert.ok(many <= 8, `${many} queries`);
  });
}

// --------------------------------------------------------------------------- ids
for (const name of ['getUserHandler', 'listUserBusinessesHandler', 'listUserActivityHandler', 'listUserLoginsHandler']) {
  test(`${name}: invalid id is 400, unknown user is 404`, async () => {
    fakePool(() => []);
    assert.equal((await call(users[name], { params: { id: 'abc' } })).statusCode, 400);
    assert.equal((await call(users[name], { params: { id: ID } })).statusCode, 404);
  });
}

// --------------------------------------------------------------------------- privacy
test('activity never reads or returns amounts, party names or free text', async () => {
  const calls = fakePool((sql) => (/COUNT/.test(sql) ? [{ total: 1, today: 0, n: 1 }] : [{
    id: ID, type: 'sale', title: 'Item Sold', business: 'Shop', business_id: ID, created_at: 'd', found: 1,
    amount: 999, subtitle: 'Invoice #1 - Ramesh', details: 'total 999',
  }]));
  const r = await call(users.listUserActivityHandler, { params: { id: ID } });
  assert.deepEqual(Object.keys(r.body.data[0]).sort(), ['business', 'businessId', 'date', 'id', 'title', 'type']);
  for (const c of calls) assert.doesNotMatch(c.sql, /\b(amount|subtitle|details|party_name)\b/);
});

test('activity and login filters reject unknown values', () => {
  assert.throws(() => users.buildActivityFilter(ID, { types: 'sale,secret' }), users.BadRequest);
  assert.throws(() => users.buildActivityFilter(ID, { businessId: 'x' }), users.BadRequest);
  assert.throws(() => users.buildLoginFilter(ID, { methods: 'Apple' }), users.BadRequest);
  assert.throws(() => users.buildLoginFilter(ID, { status: 'maybe' }), users.BadRequest);
});

// --------------------------------------------------------------------------- user agent
test('user agent: browsers and phones', () => {
  const ua = logins.describeClient;
  const win = ua('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', 'web');
  assert.deepEqual(win, { device: 'Windows', platform: 'Web', os: 'Windows', browser: 'Chrome' });
  const edge = ua('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0', null);
  assert.equal(edge.browser, 'Edge');
  const ios = ua('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605 Version/18.1 Mobile Safari/604', null);
  assert.deepEqual(ios, { device: 'iPhone', platform: 'Web', os: 'iOS 18.1', browser: 'Safari' });
  const mac = ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605 Version/18 Safari/605', null);
  assert.equal(mac.device, 'Mac');
});

test('user agent: the apps', () => {
  const ua = logins.describeClient;
  assert.deepEqual(ua('okhttp/4.12.0', 'android'), { device: 'Android', platform: 'Mobile App', os: 'Android', browser: 'Android App' });
  assert.deepEqual(ua('okhttp/4.12.0', null), { device: 'Android', platform: 'Mobile App', os: 'Android', browser: 'Android App' });
  assert.deepEqual(ua('JOYN/5 CFNetwork/1568 Darwin/24', 'ios'), { device: 'iPhone', platform: 'Mobile App', os: 'iOS', browser: 'iOS App' });
  assert.deepEqual(ua('curl/8', null), { device: null, platform: null, os: null, browser: null });
  assert.deepEqual(ua(undefined, null), { device: null, platform: null, os: null, browser: null });
});

test('client ip: uses the address added by the proxy, not one the client claims', () => {
  assert.equal(logins.clientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 9.9.9.9' }, ip: '127.0.0.1' }), '9.9.9.9');
  assert.equal(logins.clientIp({ headers: {}, ip: '10.0.0.5' }), '10.0.0.5');
  assert.equal(logins.clientIp({ headers: { 'x-forwarded-for': '<script>' }, ip: undefined }), null);
});

// --------------------------------------------------------------------------- recording
const req = { headers: { 'user-agent': 'okhttp/4' }, ip: '10.0.0.5' };
test('recording a login never throws, even when the table is missing', async () => {
  const pool = { query: async () => { throw Object.assign(new Error('no table'), { code: '42P01' }); } };
  await logins.recordLoginSuccess(pool, req, { userId: ID, method: 'Phone', platform: null });
  await logins.recordOtpFailure(pool, req, { phone: '9812582105', platform: null });
});
test('a failed OTP stores no OTP or phone number and only matches existing users', async () => {
  const calls = [];
  await logins.recordOtpFailure({ query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; } }, req, { phone: '9812582105', platform: 'android' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /FROM users u\s+WHERE u\.phone_number = \$1/);
  assert.doesNotMatch(calls[0].sql.split('SELECT')[0], /phone|otp/i);
});
