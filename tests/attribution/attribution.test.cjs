// Attribution tests: input sanitizing, platform whitelist, column/value alignment, and
// source checks that attribution and platform are written only on NEW user rows.
// Runs against a fresh build: node tests\attribution\run-attribution-tests.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const BUILD = process.env.ATTRIBUTION_BUILD_DIR || path.join(os.tmpdir(), 'joyn-attribution-build');
const SRC = process.env.SRC_ROOT || path.resolve(__dirname, '..', '..', 'src');
const util = require(path.join(BUILD, 'utils', 'attribution.utils.js'));

const { sanitizeAttribution, attributionValues, ATTRIBUTION_COLUMNS_SQL, sanitizePlatform, ATTRIBUTION_KEYS } = util;
const authSource = fs.readFileSync(path.join(SRC, 'controllers', 'auth.controller.ts'), 'utf8');

// ---------------------------------------------------------------------------
test('sanitizeAttribution keeps only whitelisted keys, trimmed', () => {
  const out = sanitizeAttribution({
    gclid: '  abc123  ',
    utm_source: 'google',
    landing_page: '/signup?x=1',
    role: 'admin',
    user_id: 'not-allowed',
    is_admin: true,
  });
  assert.equal(out.gclid, 'abc123');
  assert.equal(out.utm_source, 'google');
  assert.equal(out.landing_page, '/signup?x=1');
  assert.equal(out.gbraid, null);
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'role'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'user_id'), false);
  assert.equal(Object.keys(out).length, ATTRIBUTION_KEYS.length);
});

test('sanitizeAttribution returns null when nothing usable is sent', () => {
  assert.equal(sanitizeAttribution(undefined), null);
  assert.equal(sanitizeAttribution(null), null);
  assert.equal(sanitizeAttribution('gclid=abc'), null);
  assert.equal(sanitizeAttribution(['gclid']), null);
  assert.equal(sanitizeAttribution({}), null);
  assert.equal(sanitizeAttribution({ gclid: '   ', utm_source: '' }), null);
  assert.equal(sanitizeAttribution({ gclid: 12345 }), null, 'non-string values are dropped');
});

test('sanitizeAttribution clips values to 500 characters', () => {
  const out = sanitizeAttribution({ utm_campaign: 'x'.repeat(900) });
  assert.equal(out.utm_campaign.length, 500);
});

test('ATTRIBUTION_KEYS is exactly the agreed set', () => {
  assert.deepEqual(
    [...ATTRIBUTION_KEYS],
    ['gclid', 'gbraid', 'wbraid', 'fbclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'landing_page']
  );
});

test('column list and values stay aligned (same order, same count)', () => {
  const columns = ATTRIBUTION_COLUMNS_SQL.split(',').map((c) => c.trim().replace(/"/g, ''));
  assert.deepEqual(columns, [...ATTRIBUTION_KEYS]);
  const values = attributionValues(sanitizeAttribution({ gbraid: 'g1', landing_page: '/p' }));
  assert.equal(values.length, columns.length);
  assert.equal(values[columns.indexOf('gbraid')], 'g1');
  assert.equal(values[columns.indexOf('landing_page')], '/p');
  assert.equal(values[columns.indexOf('gclid')], null);
});

test('attributionValues gives all nulls when attribution is missing', () => {
  const values = attributionValues(null);
  assert.equal(values.length, ATTRIBUTION_KEYS.length);
  assert.ok(values.every((v) => v === null));
});

// ---------------------------------------------------------------------------
test('sanitizePlatform accepts web, android and ios, case-insensitively', () => {
  assert.equal(sanitizePlatform('web'), 'web');
  assert.equal(sanitizePlatform(' Android '), 'android');
  assert.equal(sanitizePlatform('IOS'), 'ios');
});

test('sanitizePlatform rejects unknown, empty and non-string values', () => {
  assert.equal(sanitizePlatform('windows'), null);
  assert.equal(sanitizePlatform(''), null);
  assert.equal(sanitizePlatform("web'; DROP TABLE users;--"), null);
  assert.equal(sanitizePlatform(undefined), null);
  assert.equal(sanitizePlatform(['android']), null);
});

// ---------------------------------------------------------------------------
// Source checks: the auth controller must write attribution and platform only in the
// INSERT that runs when no user exists yet, and must never UPDATE them.

// For each users INSERT that carries attribution, the nearest preceding new-user guard must
// be the same branch: no "} else {" between the guard and the INSERT, and isNewUser = true follows it.
function assertInsertIsNewUserOnly(insertMarker) {
  const insertAt = authSource.indexOf(insertMarker);
  assert.notEqual(insertAt, -1, `INSERT not found: ${insertMarker}`);
  const guardAt = authSource.lastIndexOf('if (userResult.rows.length === 0) {', insertAt);
  assert.notEqual(guardAt, -1, 'new-user guard not found before INSERT');
  const between = authSource.slice(guardAt, insertAt);
  assert.equal(between.includes('} else {'), false, 'INSERT must sit in the same branch as the new-user guard');
  const after = authSource.slice(insertAt, insertAt + 400);
  assert.match(after, /isNewUser = true;/);
}

test('verify-otp writes attribution and platform only in the new-user INSERT', () => {
  assertInsertIsNewUserOnly('INSERT INTO users (phone_number, full_name, ${ATTRIBUTION_COLUMNS_SQL}, "platform")');
});

test('google login writes attribution and platform only in the new-user INSERT', () => {
  assertInsertIsNewUserOnly('INSERT INTO users (email, full_name, phone_number, ${ATTRIBUTION_COLUMNS_SQL}, "platform")');
});

test('no UPDATE statement ever writes attribution or platform columns', () => {
  const updates = authSource.match(/UPDATE\s+users[\s\S]{0,400}?(?:;|`|"|\))/gi) || [];
  for (const stmt of updates) {
    assert.doesNotMatch(stmt, /platform|gclid|gbraid|wbraid|fbclid|utm_|landing_page|ATTRIBUTION/i, stmt);
  }
  assert.doesNotMatch(authSource, /SET\s+[^`]*(platform|gclid|utm_|landing_page)\s*=/i);
});

test('both auth flows sanitize attribution and platform from the request body', () => {
  assert.match(authSource, /sanitizeAttribution\(\(req\.body as any\)\?\.attribution\)/);
  assert.match(authSource, /sanitizeAttribution\(body\.attribution\)/);
  assert.match(authSource, /sanitizePlatform\(\(req\.body as any\)\?\.platform\)/);
  assert.match(authSource, /sanitizePlatform\(\(body as any\)\.platform\)/);
});
