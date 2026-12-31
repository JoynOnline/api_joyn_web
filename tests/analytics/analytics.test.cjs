// Analytics (GA4 Measurement Protocol) tests.
// Runs against a FRESH compiled copy of src/ (never dist/, never a live database).
// PowerShell, from the repository root. This builds first, then runs this file:
//   node tests\analytics\run-analytics-tests.cjs
// Database uniqueness, lease locking (FOR UPDATE SKIP LOCKED) and retention deletes are
// checked here against fakes and SQL text. They are verified against a real database only
// when the migration is applied to a separate development database.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BUILD = process.env.ANALYTICS_BUILD_DIR || path.join(os.tmpdir(), 'joyn-analytics-build');
const svc = require(path.join(BUILD, 'services', 'analytics.service.js'));
const disp = require(path.join(BUILD, 'services', 'analytics.dispatcher.js'));

const BIZ_A = '11111111-1111-4111-8111-111111111111';
const BIZ_B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const REC = '44444444-4444-4444-8444-444444444444';

const CFG = {
  web: { measurementId: 'G-TEST000000', apiSecret: 'SECRET_WEB_VALUE' },
  android: { firebaseAppId: '1:1234567890:android:abcdef', apiSecret: 'SECRET_ANDROID_VALUE' },
};

// ---------------------------------------------------------------------------
test('milestones are keyed per business; usage events per record', () => {
  assert.equal(
    svc.buildEventKey('first_item_added', BIZ_A, REC),
    'milestone:first_item_added:' + BIZ_A
  );
  assert.notEqual(
    svc.buildEventKey('first_item_added', BIZ_A, REC),
    svc.buildEventKey('first_item_added', BIZ_B, REC),
    'two businesses must each get their own milestone'
  );
  assert.equal(svc.buildEventKey('invoice_created', BIZ_A, REC), 'invoice_created:' + REC);
  assert.notEqual(
    svc.buildEventKey('invoice_created', BIZ_A, REC),
    svc.buildEventKey('invoice_created', BIZ_A, '55555555-5555-4555-8555-555555555555')
  );
});

test('parameter helpers use the documented values', () => {
  assert.equal(svc.paymentDirection(1), 'out');
  assert.equal(svc.paymentDirection(0), 'in');
  assert.equal(svc.paymentMode('UPI'), 'upi');
  assert.equal(svc.paymentMode('Cheque'), 'other');
  assert.equal(svc.gstFlag([{ taxRatePercent: 0 }, { taxRatePercent: 18 }]), 'yes');
  assert.equal(svc.gstFlag([{ taxRatePercent: 0 }]), 'no');
  assert.equal(svc.gstFlag(JSON.stringify([{ tax_rate_percent: 5 }])), 'yes');
  assert.equal(svc.gstFlag('not json'), 'no');
  assert.equal(svc.moneyValue('1234.567'), 1234.57);
  assert.equal(svc.moneyValue('abc'), 0);
});

test('client identity: web needs client_id, mobile needs app_instance_id', () => {
  assert.deepEqual(
    svc.sanitizeClientIdentity('web', { client_id: '123.456', session_id: '1700000123' }),
    { client_id: '123.456', session_id: '1700000123', app_instance_id: null }
  );
  assert.equal(svc.sanitizeClientIdentity('web', { session_id: '1' }), null);
  assert.deepEqual(
    svc.sanitizeClientIdentity('android', { app_instance_id: 'abc123' }),
    { client_id: null, session_id: null, app_instance_id: 'abc123' }
  );
  assert.equal(svc.sanitizeClientIdentity('android', { app_instance_id: 'bad value; DROP' }), null);
  assert.equal(svc.sanitizeClientIdentity('ios', null), null);
  assert.equal(svc.sanitizeClientIdentity('android', ['x']), null);
});

test('GA4 config: a platform is enabled only when both of its values exist', () => {
  const cfg = svc.loadGa4Config({
    GA4_MEASUREMENT_ID: 'G-X',
    GA4_API_SECRET_WEB: 's1',
    GA4_FIREBASE_APP_ID_ANDROID: '1:2:android:3',
    // Android secret missing on purpose
    GA4_FIREBASE_APP_ID_IOS: '1:2:ios:3',
    GA4_API_SECRET_IOS: 's3',
  });
  assert.ok(cfg.web);
  assert.equal(cfg.android, undefined);
  assert.equal(cfg.ios, undefined, 'iOS values alone must not enable iOS');
  assert.deepEqual(svc.enabledPlatforms(cfg), ['web']);
  assert.deepEqual(svc.enabledPlatforms(svc.loadGa4Config({})), []);
});

test('GA4 config: iOS is enabled only with GA4_ENABLE_IOS=true and both iOS values', () => {
  const iosEnv = { GA4_FIREBASE_APP_ID_IOS: '1:2:ios:3', GA4_API_SECRET_IOS: 's3' };
  assert.equal(svc.loadGa4Config(iosEnv).ios, undefined);
  assert.equal(svc.loadGa4Config({ ...iosEnv, GA4_ENABLE_IOS: 'false' }).ios, undefined);
  assert.ok(svc.loadGa4Config({ ...iosEnv, GA4_ENABLE_IOS: 'true' }).ios);
  assert.equal(svc.loadGa4Config({ GA4_ENABLE_IOS: 'true', GA4_FIREBASE_APP_ID_IOS: '1:2:ios:3' }).ios, undefined,
    'flag without the secret is still disabled');
});

test('collect URLs: web uses measurement_id, apps use firebase_app_id, debug uses validation endpoint', () => {
  const web = svc.buildCollectUrl('web', CFG);
  assert.ok(web.startsWith('https://www.google-analytics.com/mp/collect?'));
  assert.ok(web.includes('measurement_id=G-TEST000000'));
  assert.ok(web.includes('api_secret=SECRET_WEB_VALUE'));

  const android = svc.buildCollectUrl('android', CFG);
  assert.ok(android.includes('firebase_app_id='));
  assert.ok(android.includes('api_secret=SECRET_ANDROID_VALUE'));

  assert.ok(svc.buildCollectUrl('web', CFG, true).startsWith('https://www.google-analytics.com/debug/mp/collect?'));
  assert.equal(svc.buildCollectUrl('ios', CFG), null, 'unconfigured platform has no URL');
});

test('web Measurement Protocol payload: client_id, user_id, session_id, platform, documented params', () => {
  const body = svc.buildMeasurementProtocolBody({
    name: 'first_invoice_created',
    params: { value: 2500, currency: 'INR' },
    userId: USER,
    platform: 'web',
    identity: { client_id: '1234567890.1700000000', session_id: '1700000123', app_instance_id: null },
  });
  assert.equal(body.client_id, '1234567890.1700000000');
  assert.equal(body.user_id, USER);
  assert.equal(body.app_instance_id, undefined);
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0].name, 'first_invoice_created');
  assert.deepEqual(body.events[0].params, {
    value: 2500,
    currency: 'INR',
    platform: 'web',
    engagement_time_msec: 100,
    session_id: '1700000123',
  });
});

test('android Measurement Protocol payload: app_instance_id, no client_id, no session_id', () => {
  const body = svc.buildMeasurementProtocolBody({
    name: 'payment_recorded',
    params: { direction: 'in', mode: 'upi' },
    userId: USER,
    platform: 'android',
    identity: { client_id: null, session_id: null, app_instance_id: 'abc123def' },
    timestampMicros: 1700000000000000,
  });
  assert.equal(body.app_instance_id, 'abc123def');
  assert.equal(body.client_id, undefined);
  assert.equal(body.timestamp_micros, 1700000000000000);
  assert.equal(body.events[0].params.platform, 'android');
  assert.equal(body.events[0].params.session_id, undefined);
});

test('payload is null when the identity does not match the platform', () => {
  assert.equal(
    svc.buildMeasurementProtocolBody({
      name: 'item_added', params: {}, userId: USER, platform: 'web',
      identity: { client_id: null, session_id: null, app_instance_id: 'x' },
    }),
    null
  );
  assert.equal(
    svc.buildMeasurementProtocolBody({
      name: 'item_added', params: {}, userId: USER, platform: 'android',
      identity: { client_id: 'x', session_id: null, app_instance_id: null },
    }),
    null
  );
});

// ---------------------------------------------------------------------------
// Fake PostgreSQL client that enforces UNIQUE(event_key) like the real table.
function fakeOutboxClient(state) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
      if (state.failInsert && /^INSERT INTO analytics_event_outbox/.test(sql.trim())) {
        throw Object.assign(new Error("boom"), { code: "23514" });
      }
      if (/^INSERT INTO analytics_event_outbox/.test(sql.trim())) {
        const key = params[0];
        if (state.rows.has(key)) return { rowCount: 0, rows: [] };
        state.rows.set(key, {
          event_key: key, event_name: params[1], business_id: params[2], user_id: params[3],
          platform: params[4], params: JSON.parse(params[5]), status: params[6], last_error: params[7],
        });
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
  };
}

test('recordAnalyticsEvent: a second first-milestone for the same business is ignored', async () => {
  const state = { rows: new Map() };
  const client = fakeOutboxClient(state);
  const ev = (biz, rec) => ({
    name: 'first_item_added', businessId: biz, recordId: rec, userId: USER, platform: 'android', params: {},
  });
  await svc.recordAnalyticsEvent(client, ev(BIZ_A, REC));
  await svc.recordAnalyticsEvent(client, ev(BIZ_A, '55555555-5555-4555-8555-555555555555'));
  await svc.recordAnalyticsEvent(client, ev(BIZ_B, REC));
  assert.equal(state.rows.size, 2, 'one milestone per business: A and B only');
  assert.equal(state.rows.get('milestone:first_item_added:' + BIZ_A).status, 'pending');
});

test('recordAnalyticsEvent: repeating the same usage record does not create a second event', async () => {
  const state = { rows: new Map() };
  const client = fakeOutboxClient(state);
  const input = { name: 'invoice_created', businessId: BIZ_A, recordId: REC, userId: USER, platform: 'web', params: { value: 10 } };
  await svc.recordAnalyticsEvent(client, input);
  await svc.recordAnalyticsEvent(client, input);
  assert.equal(state.rows.size, 1);
});

test('recordAnalyticsEvent: missing platform is recorded as skipped, not sent', async () => {
  const state = { rows: new Map() };
  await svc.recordAnalyticsEvent(fakeOutboxClient(state), {
    name: 'payment_recorded', businessId: BIZ_A, recordId: REC, userId: USER, platform: null, params: {},
  });
  const row = state.rows.get('payment_recorded:' + REC);
  assert.equal(row.status, 'skipped');
  assert.equal(row.last_error, 'platform_unknown');
});

test('recordAnalyticsEvent: a failing insert uses a savepoint and never throws', async () => {
  const state = { rows: new Map(), failInsert: true };
  const client = fakeOutboxClient(state);
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (msg) => warnings.push(String(msg));
  try {
    await svc.recordAnalyticsEvent(client, {
      name: 'invoice_created', businessId: BIZ_A, recordId: REC, userId: USER, platform: 'web', params: {},
    });
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(client.calls, [
    'SAVEPOINT analytics_event',
    'INSERT INTO analytics_event_outbox',
    'ROLLBACK TO SAVEPOINT',
  ]);
  assert.ok(warnings.some((w) => w.includes('code=23514')), 'logs only the error code');
  assert.ok(!warnings.some((w) => w.includes('boom')), 'does not log the error message');
});

test('withAnalyticsTransaction: commits with the business write; rolls back and rethrows on business error', async () => {
  const sqlSeen = [];
  const fakePool = {
    async connect() {
      return {
        async query(sql) { sqlSeen.push(sql.trim().split(/\s+/)[0]); return { rows: [{ id: REC }], rowCount: 1 }; },
        release() { sqlSeen.push('RELEASE'); },
      };
    },
  };
  const ok = await svc.withAnalyticsTransaction(
    fakePool,
    async (client) => client.query('INSERT INTO items VALUES (1)'),
    (result) => [{ name: 'first_item_added', businessId: BIZ_A, recordId: result.rows[0].id, userId: USER, platform: 'android', params: {} }]
  );
  assert.equal(ok.rows[0].id, REC);
  assert.deepEqual(sqlSeen.slice(0, 2), ['BEGIN', 'INSERT']);
  assert.ok(sqlSeen.includes('COMMIT'));
  assert.ok(!sqlSeen.includes('ROLLBACK'));

  sqlSeen.length = 0;
  await assert.rejects(
    svc.withAnalyticsTransaction(
      fakePool,
      async () => { throw new Error('business failure'); },
      () => []
    ),
    /business failure/
  );
  assert.ok(sqlSeen.includes('ROLLBACK'));
  assert.ok(!sqlSeen.includes('COMMIT'));
});

test('saveAnalyticsIdentity: replaces the stored identity on every login and never throws', async () => {
  const writes = [];
  const pool = {
    async query(sql, params) {
      writes.push({ sql, params });
      return { rows: [], rowCount: 1 };
    },
  };
  const ok = await svc.saveAnalyticsIdentity(pool, USER, 'android', { app_instance_id: 'aaa111' });
  assert.equal(ok, true);
  assert.ok(/ON CONFLICT \(user_id, platform\) DO UPDATE/.test(writes[0].sql));
  assert.deepEqual(writes[0].params, [USER, 'android', null, null, 'aaa111']);

  assert.equal(await svc.saveAnalyticsIdentity(pool, USER, null, { app_instance_id: 'aaa111' }), false);
  assert.equal(await svc.saveAnalyticsIdentity(pool, USER, 'android', {}), false);

  const failingPool = { async query() { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }) } };
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await svc.saveAnalyticsIdentity(failingPool, USER, 'web', { client_id: '1.2' }), false);
  } finally {
    console.warn = originalWarn;
  }
});

// ---------------------------------------------------------------------------
// Dispatcher with a fake outbox (claim -> identity -> post -> status update).
function fakeDispatchPool(rows, identities) {
  const updates = [];
  return {
    updates,
    async query(sql, params = []) {
      const s = sql.trim();
      if (s.startsWith('WITH due AS')) {
        return { rows: rows.splice(0, rows.length) };
      }
      if (s.startsWith('SELECT client_id, session_id, app_instance_id')) {
        const id = identities.find((i) => i.user_id === params[0] && i.platform === params[1]);
        return { rows: id ? [id] : [] };
      }
      updates.push({ sql: s, params });
      return { rows: [] };
    },
  };
}

const ROW = (over = {}) => ({
  id: '1', event_name: 'payment_recorded', user_id: USER, platform: 'android',
  params: { direction: 'in', mode: 'cash' }, created_at: new Date(Date.now() - 60000), attempts: 1, ...over,
});

test('dispatch: 2xx marks sent; body and URL are the Measurement Protocol ones', async () => {
  const pool = fakeDispatchPool([ROW()], [{ user_id: USER, platform: 'android', app_instance_id: 'aaa111', client_id: null, session_id: null }]);
  const sent = [];
  const stats = await disp.dispatchDueAnalyticsEvents(pool, CFG, async (url, body) => {
    sent.push({ url, body });
    return { status: 204 };
  });
  assert.equal(stats.sent, 1);
  assert.equal(
    sent[0].url,
    'https://www.google-analytics.com/mp/collect?firebase_app_id=1%3A1234567890%3Aandroid%3Aabcdef&api_secret=SECRET_ANDROID_VALUE'
  );
  assert.equal(sent[0].body.app_instance_id, 'aaa111');
  assert.equal(sent[0].body.events[0].name, 'payment_recorded');
  assert.ok(pool.updates.some((u) => /status = 'sent'/.test(u.sql)));
});

test('dispatch: 5xx and 429 are retried with backoff; other 4xx fail without retry', async () => {
  const id = [{ user_id: USER, platform: 'android', app_instance_id: 'aaa111', client_id: null, session_id: null }];

  const retryPool = fakeDispatchPool([ROW({ attempts: 2 })], id);
  const r = await disp.dispatchDueAnalyticsEvents(retryPool, CFG, async () => ({ status: 503 }));
  assert.equal(r.retried, 1);
  assert.ok(retryPool.updates.some((u) => /next_attempt_at = now\(\)/.test(u.sql)));

  const failPool = fakeDispatchPool([ROW()], id);
  const f = await disp.dispatchDueAnalyticsEvents(failPool, CFG, async () => ({ status: 400 }));
  assert.equal(f.failed, 1);
  assert.ok(failPool.updates.some((u) => /status = \$2/.test(u.sql) && u.params[1] === 'failed'));
});

test('dispatch: exhausted attempts become failed', async () => {
  const id = [{ user_id: USER, platform: 'android', app_instance_id: 'aaa111', client_id: null, session_id: null }];
  const pool = fakeDispatchPool([ROW({ attempts: disp.MAX_ATTEMPTS })], id);
  const s = await disp.dispatchDueAnalyticsEvents(pool, CFG, async () => ({ status: 500 }));
  assert.equal(s.failed, 1);
  assert.equal(s.retried, 0);
});

test('dispatch: missing identity inside 72h stays pending and is checked again, not skipped', async () => {
  const pool = fakeDispatchPool([ROW()], []);
  let posted = false;
  const s = await disp.dispatchDueAnalyticsEvents(pool, CFG, async () => { posted = true; return { status: 204 }; });
  assert.equal(s.deferred, 1);
  assert.equal(s.skipped, 0);
  assert.equal(posted, false);
  const defer = pool.updates.find((u) => u.params.includes('identity_missing'));
  assert.ok(defer, 'deferral recorded with reason identity_missing');
  assert.ok(/status = 'pending'/.test(defer.sql), 'only pending rows are touched');
  assert.equal(defer.params[1], disp.IDENTITY_RETRY_SECONDS);
  assert.ok(!pool.updates.some((u) => u.params.includes('skipped')), 'must not be skipped yet');
});

test('dispatch: identity arriving later (next login) lets the deferred event send', async () => {
  const identities = [];
  const first = await disp.dispatchDueAnalyticsEvents(fakeDispatchPool([ROW()], identities), CFG, async () => ({ status: 204 }));
  assert.equal(first.deferred, 1);

  identities.push({ user_id: USER, platform: 'android', app_instance_id: 'aaa111', client_id: null, session_id: null });
  let posted = 0;
  const second = await disp.dispatchDueAnalyticsEvents(fakeDispatchPool([ROW()], identities), CFG, async () => {
    posted++;
    return { status: 204 };
  });
  assert.equal(second.sent, 1);
  assert.equal(posted, 1);
});

test('dispatch: missing identity after 72h is skipped with a clear reason', async () => {
  const pool = fakeDispatchPool([ROW({ created_at: new Date(Date.now() - 73 * 3600_000) })], []);
  let posted = false;
  const s = await disp.dispatchDueAnalyticsEvents(pool, CFG, async () => { posted = true; return { status: 204 }; });
  assert.equal(s.skipped, 1);
  assert.equal(s.deferred, 0);
  assert.equal(posted, false);
  const expired = pool.updates.find((u) => u.params.includes('identity_expired_72h'));
  assert.ok(expired, 'skip reason is identity_expired_72h');
  assert.ok(expired.params.includes('skipped'));
});

test('identity window: open up to 72h after the event, closed after; bad dates are closed', () => {
  const now = Date.parse('2026-12-30T10:00:00Z');
  assert.equal(disp.identityWindowOpen(new Date(now - 72 * 3600_000), now), true);
  assert.equal(disp.identityWindowOpen(new Date(now - 72 * 3600_000 - 1), now), false);
  assert.equal(disp.identityWindowOpen('not a date', now), false);
});

test('dispatch: secrets never appear in logs, even when the transport error carries the URL', async () => {
  const id = [{ user_id: USER, platform: 'android', app_instance_id: 'aaa111', client_id: null, session_id: null }];
  const pool = fakeDispatchPool([ROW()], id);
  const logs = [];
  const originalWarn = console.warn;
  const originalLog = console.log;
  console.warn = (...a) => logs.push(a.join(' '));
  console.log = (...a) => logs.push(a.join(' '));
  try {
    await disp.dispatchDueAnalyticsEvents(pool, CFG, async (url) => {
      throw Object.assign(new Error('timeout of 5000ms exceeded for ' + url), { code: 'ECONNABORTED' });
    });
  } finally {
    console.warn = originalWarn;
    console.log = originalLog;
  }
  const joined = logs.join('\n');
  assert.ok(!joined.includes('SECRET_ANDROID_VALUE'));
  assert.ok(!joined.includes('SECRET_WEB_VALUE'));
  assert.equal(pool.updates.length, 1);
  assert.ok(pool.updates[0].params.includes('network_ECONNABORTED'));
  const stored = JSON.stringify(pool.updates);
  assert.ok(!stored.includes('SECRET_ANDROID_VALUE'), 'stored last_error must not contain the secret');
});

test('retry backoff grows and is capped at 6 hours', () => {
  assert.equal(disp.retryDelaySeconds(1), 120);
  assert.equal(disp.retryDelaySeconds(2), 240);
  assert.equal(disp.retryDelaySeconds(8), 256 * 60);
  assert.equal(disp.retryDelaySeconds(9), 360 * 60);
  assert.equal(disp.retryDelaySeconds(30), 360 * 60);
});

test('timestamp_micros only within GA4 accepted window', () => {
  const now = Date.parse('2026-12-30T10:00:00Z');
  assert.equal(disp.timestampMicrosFor(new Date(now - 60_000), now), (now - 60_000) * 1000);
  assert.equal(disp.timestampMicrosFor(new Date(now - 73 * 3600_000), now), undefined);
  assert.equal(disp.timestampMicrosFor(new Date(now + 60_000), now), undefined);
});

test('no GA4 configuration: dispatch does nothing and the dispatcher does not start', async () => {
  const pool = fakeDispatchPool([ROW()], []);
  const s = await disp.dispatchDueAnalyticsEvents(pool, {}, async () => ({ status: 204 }));
  assert.equal(s.claimed, 0);
  assert.equal(disp.startAnalyticsDispatcher(pool, {}), null);
});

// ---------------------------------------------------------------------------
// Lease and concurrent dispatchers
test('lease: 600s is at least twice a worst-case batch (BATCH_SIZE requests x REQUEST_TIMEOUT_MS)', () => {
  const worstCaseSeconds = disp.BATCH_SIZE * disp.REQUEST_TIMEOUT_MS / 1000;
  assert.equal(disp.LEASE_SECONDS, 600);
  assert.ok(disp.LEASE_SECONDS >= 2 * worstCaseSeconds,
    `lease ${disp.LEASE_SECONDS}s must be at least twice ${worstCaseSeconds}s`);
});

test('claim: rows are locked with FOR UPDATE SKIP LOCKED and leased for LEASE_SECONDS', async () => {
  const seen = [];
  const pool = { async query(sql, params) { seen.push({ sql, params }); return { rows: [] }; } };
  await disp.claimDueEvents(pool, ['android']);
  assert.ok(/FOR UPDATE SKIP LOCKED/.test(seen[0].sql), 'claim must skip rows another dispatcher holds');
  assert.ok(/next_attempt_at = now\(\) \+ make_interval\(secs => \$3/.test(seen[0].sql),
    'claim must push next_attempt_at past the lease');
  assert.equal(seen[0].params[1], disp.BATCH_SIZE);
  assert.equal(seen[0].params[2], disp.LEASE_SECONDS);
});

// In-memory model of the claim rule in claimDueEvents: a row is claimable when pending and
// next_attempt_at <= now; a claim moves next_attempt_at to now + lease. The real guarantee
// comes from the SQL (checked above) and is confirmed on a development database.
function modelClaim(outbox, nowMs, leaseSeconds = disp.LEASE_SECONDS) {
  const claimed = [];
  for (const r of outbox) {
    if (claimed.length >= disp.BATCH_SIZE) break;
    if (r.status === 'pending' && r.next <= nowMs) {
      r.next = nowMs + leaseSeconds * 1000;
      r.attempts++;
      claimed.push(r.id);
    }
  }
  return claimed;
}

test('concurrent dispatchers: a claimed row is hidden from another dispatcher until its lease expires', () => {
  const t0 = Date.parse('2026-12-30T10:00:00Z');
  const outbox = [{ id: 1, status: 'pending', next: t0, attempts: 0 }];
  assert.deepEqual(modelClaim(outbox, t0), [1], 'dispatcher A claims the row');
  assert.deepEqual(modelClaim(outbox, t0 + 1000), [], 'dispatcher B, 1s later: nothing to claim');
  assert.deepEqual(modelClaim(outbox, t0 + 599_000), [], 'dispatcher B, just before expiry: still nothing');
  assert.deepEqual(modelClaim(outbox, t0 + 600_000), [1], 'lease expired: the row is due again');
  assert.equal(outbox[0].attempts, 2);
});

test('concurrent dispatchers: two dispatchers never receive the same row in one pass', () => {
  const t0 = Date.parse('2026-12-30T10:00:00Z');
  const outbox = [1, 2, 3].map((id) => ({ id, status: 'pending', next: t0, attempts: 0 }));
  const a = modelClaim(outbox, t0, 600);
  const b = modelClaim(outbox, t0, 600);
  assert.deepEqual(a, [1, 2, 3]);
  assert.deepEqual(b, [], 'second dispatcher finds every row leased');
});

// ---------------------------------------------------------------------------
// Retention
test('retention: only sent and skipped rows are deleted, and only after the retention period', async () => {
  const calls = [];
  const pool = { async query(sql, params) { calls.push({ sql, params }); return { rowCount: 3 }; } };
  const removed = await disp.cleanupAnalyticsOutbox(pool);
  assert.equal(removed, 3);
  assert.equal(disp.RETENTION_DAYS, 90);
  const sql = calls[0].sql.trim();
  assert.ok(/^DELETE FROM analytics_event_outbox/.test(sql));
  assert.ok(/status IN \('sent', 'skipped'\)/.test(sql));
  const where = sql.slice(sql.indexOf('WHERE'));
  assert.ok(!/pending|failed/.test(where), 'pending and failed rows must never be selected');
  assert.deepEqual(calls[0].params, [90, 1000]);
});

test('retention: a row is kept until its retention period has passed (age checked by SQL, not deleted early)', async () => {
  const calls = [];
  const pool = { async query(sql) { calls.push(sql); return { rowCount: 0 }; } };
  assert.equal(await disp.cleanupAnalyticsOutbox(pool, 90), 0);
  assert.ok(/COALESCE\(sent_at, created_at\) < now\(\) - make_interval\(days => \$1::int\)/.test(calls[0]));
});

// ---------------------------------------------------------------------------
// Regression: analytics cannot break a business write
test('withAnalyticsTransaction: an event-building error does not roll back a successful business write', async () => {
  const sqlSeen = [];
  const fakePool = {
    async connect() {
      return {
        async query(sql) { sqlSeen.push(sql.trim().split(/\s+/)[0]); return { rows: [{ id: REC }], rowCount: 1 }; },
        release() { sqlSeen.push('RELEASE'); },
      };
    },
  };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  let result;
  try {
    result = await svc.withAnalyticsTransaction(
      fakePool,
      async (client) => client.query('INSERT INTO items VALUES (1)'),
      () => { throw Object.assign(new TypeError('bad input BIZ_SECRET_MSG'), { code: 'ERR_BUILD' }); }
    );
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(result.rows[0].id, REC, 'the business result is returned');
  assert.ok(sqlSeen.includes('COMMIT'), 'the business write commits');
  assert.ok(!sqlSeen.includes('ROLLBACK'), 'analytics error must not roll back');
  assert.ok(warnings.some((w) => w.includes('code=ERR_BUILD')), 'logs the error code');
  assert.ok(!warnings.some((w) => w.includes('BIZ_SECRET_MSG')), 'does not log the error message');
});

// ---------------------------------------------------------------------------
// item_added, party_added, purchase_created: usage events, one per record.
const fs = require('node:fs');
const OTHER_REC = '55555555-5555-4555-8555-555555555555';
const USAGE_EVENTS = ['item_added', 'party_added', 'purchase_created'];

test('usage events are keyed per record, not per business, and are not milestones', () => {
  for (const name of USAGE_EVENTS) {
    assert.equal(svc.isMilestoneEvent(name), false, name + ' is not a milestone');
    assert.equal(svc.buildEventKey(name, BIZ_A, REC), name + ':' + REC);
    assert.notEqual(svc.buildEventKey(name, BIZ_A, REC), svc.buildEventKey(name, BIZ_A, OTHER_REC));
  }
});

test('item_added, party_added, purchase_created: the same record twice writes one outbox row each', async () => {
  const state = { rows: new Map() };
  const client = fakeOutboxClient(state);
  for (const name of USAGE_EVENTS) {
    const input = { name, businessId: BIZ_A, recordId: REC, userId: USER, platform: 'android', params: {} };
    await svc.recordAnalyticsEvent(client, input);
    await svc.recordAnalyticsEvent(client, input);
  }
  assert.equal(state.rows.size, 3, 'one row per event type for the record');
  for (const name of USAGE_EVENTS) {
    assert.equal(state.rows.get(name + ':' + REC).status, 'pending');
  }
});

test('item_added: two different items in the same business both record', async () => {
  const state = { rows: new Map() };
  const client = fakeOutboxClient(state);
  for (const rec of [REC, OTHER_REC]) {
    await svc.recordAnalyticsEvent(client, { name: 'item_added', businessId: BIZ_A, recordId: rec, userId: USER, platform: 'web', params: {} });
  }
  assert.equal(state.rows.size, 2);
});

test('normal API create path: item_added is written with the first-item milestone, in one transaction', async () => {
  const state = { rows: new Map() };
  const pool = {
    async connect() {
      return Object.assign(fakeOutboxClient(state), { release() {} });
    },
  };
  const createItem = () => svc.withAnalyticsTransaction(
    pool,
    async () => ({ rows: [{ id: REC }] }),
    (result) => [
      { name: 'first_item_added', businessId: BIZ_A, recordId: result.rows[0].id, userId: USER, platform: 'android', params: {} },
      { name: 'item_added', businessId: BIZ_A, recordId: result.rows[0].id, userId: USER, platform: 'android', params: {} },
    ]
  );
  await createItem();
  assert.equal(state.rows.size, 2);
  assert.ok(state.rows.has('item_added:' + REC));
  assert.ok(state.rows.has('milestone:first_item_added:' + BIZ_A));

  await createItem(); // a repeated request for the same record must not add rows
  assert.equal(state.rows.size, 2, 'repeat does not duplicate either event');
});

test('normal API create path: a second item in the same business gets item_added but no second milestone', async () => {
  const state = { rows: new Map() };
  const pool = { async connect() { return Object.assign(fakeOutboxClient(state), { release() {} }); } };
  for (const rec of [REC, OTHER_REC]) {
    await svc.withAnalyticsTransaction(
      pool,
      async () => ({ rows: [{ id: rec }] }),
      (result) => [
        { name: 'first_item_added', businessId: BIZ_A, recordId: result.rows[0].id, userId: USER, platform: 'web', params: {} },
        { name: 'item_added', businessId: BIZ_A, recordId: result.rows[0].id, userId: USER, platform: 'web', params: {} },
      ]
    );
  }
  assert.equal(state.rows.size, 3, 'two item_added rows and one milestone');
});

// Source-contract tests: the controllers need a database to run end to end, so these check
// the exact hook sites instead. A change that moves an event outside its guard fails here.
const CTRL = path.join(__dirname, '..', '..', 'src', 'controllers');
const readCtrl = (f) => fs.readFileSync(path.join(CTRL, f), 'utf8');
const countOf = (s, needle) => s.split(needle).length - 1;

test('source contract: normal API create paths record the three events once each', () => {
  assert.equal(countOf(readCtrl('items.controller.ts'), 'ANALYTICS_EVENTS.ITEM_ADDED'), 1);
  assert.equal(countOf(readCtrl('parties.controller.ts'), 'ANALYTICS_EVENTS.PARTY_ADDED'), 1);
  assert.equal(countOf(readCtrl('purchases.controller.ts'), 'ANALYTICS_EVENTS.PURCHASE_CREATED'), 1);
});

test('source contract: sync items and parties record only on a real insert of a non-deleted record', () => {
  const s = readCtrl('sync.controller.ts');
  const itemBlock = s.slice(s.indexOf('itemRes.rows[0]?.inserted === true && !isDeleted'), s.indexOf('stats.items++'));
  assert.ok(itemBlock.includes('ANALYTICS_EVENTS.ITEM_ADDED'), 'item_added inside the insert guard');
  const partyBlock = s.slice(s.indexOf('partyRes.rows[0]?.inserted === true && !isDeleted'), s.indexOf('stats.parties++'));
  assert.ok(partyBlock.includes('ANALYTICS_EVENTS.PARTY_ADDED'), 'party_added inside the insert guard');
  assert.equal(countOf(s, 'ANALYTICS_EVENTS.ITEM_ADDED'), 1);
  assert.equal(countOf(s, 'ANALYTICS_EVENTS.PARTY_ADDED'), 1);
});

test('source contract: sync purchases record only inside the insert branch and only when not deleted', () => {
  const s = readCtrl('sync.controller.ts');
  const insertBranch = s.indexOf('if (existingPo.rows.length === 0)');
  const event = s.indexOf('ANALYTICS_EVENTS.PURCHASE_CREATED');
  const stockUpdate = s.indexOf('// Increment inventory stock');
  assert.ok(insertBranch > 0 && event > insertBranch && event < stockUpdate,
    'purchase_created sits inside the existing-order insert branch');
  const guard = s.lastIndexOf('if (!isDeleted)', event);
  assert.ok(guard > insertBranch && event - guard < 400, 'guarded by !isDeleted');
  assert.equal(countOf(s, 'ANALYTICS_EVENTS.PURCHASE_CREATED'), 1);
});

test('source contract: backup restore emits no analytics events', () => {
  const b = readCtrl('backup.controller.ts');
  assert.ok(!b.includes('ANALYTICS_EVENTS'));
  assert.ok(!b.includes('recordAnalyticsEvent'));
  assert.ok(!b.includes('withAnalyticsTransaction'));
});
