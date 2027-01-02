import type { FastifyRequest, FastifyReply } from 'fastify';
import { getDbPool } from '../db/connection.js';
import { fail, likeSearch, statsFor, UUID_RE } from './admin.controller.js';

/**
 * Users, for the admin Users page. Read-only.
 * Counts only, like the businesses endpoints: no amounts, party names or invoice contents are read.
 * Every handler runs a fixed number of queries, whatever the number of rows.
 */

const MIGRATION = 'migrate_admin_users.cjs';
const ACTIVE_DAYS = 30;
const TZ = 'Asia/Kolkata'; // day boundaries

export class BadRequest extends Error {}
type Query = Record<string, unknown>;

/* ------------------------------------------------------------------ */
/* Query parameters                                                    */
/* ------------------------------------------------------------------ */

/** Collects WHERE conditions. `?` in the SQL becomes the bound parameter's number. */
class Where {
  conditions: string[] = [];
  params: any[] = [];
  add(sql: string, value?: any) {
    if (value !== undefined) {
      this.params.push(value);
      sql = sql.replace(/\?/g, '$' + this.params.length);
    }
    this.conditions.push(sql);
  }
  get sql() { return this.conditions.length ? 'WHERE ' + this.conditions.join(' AND ') : ''; }
}

function text(q: Query, key: string): string {
  const v = q[key];
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new BadRequest(`Invalid ${key}.`);
  return v.trim().slice(0, 300);
}

function oneOf<T extends string>(q: Query, key: string, allowed: readonly T[]): T | '' {
  const v = text(q, key);
  if (v && !(allowed as readonly string[]).includes(v)) throw new BadRequest(`Invalid ${key}.`);
  return v as T | '';
}

function manyOf(q: Query, key: string, allowed: readonly string[]): string[] {
  const list = text(q, key).split(',').map((x) => x.trim()).filter(Boolean);
  if (list.some((x) => !allowed.includes(x))) throw new BadRequest(`Invalid ${key}.`);
  return list;
}

function day(q: Query, key: string): string {
  const v = text(q, key);
  if (!v) return '';
  const d = new Date(v + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    throw new BadRequest(`Invalid ${key}. Use YYYY-MM-DD.`);
  }
  return v;
}

const startOfDay = (sql: string) => `((${sql})::date::timestamp AT TIME ZONE '${TZ}')`;
const TODAY = startOfDay(`NOW() AT TIME ZONE '${TZ}'`);

function dayRange(w: Where, column: string, from: string, to: string) {
  if (from) w.add(`${column} >= ${startOfDay('?')}`, from);
  if (to) w.add(`${column} < ${startOfDay('?::date + 1')}`, to);
}

function paging(q: Query, fallback = 20) {
  const limit = Math.min(Math.max(parseInt(text(q, 'limit'), 10) || fallback, 1), 100);
  const page = Math.min(Math.max(parseInt(text(q, 'page'), 10) || 1, 1), 1000000);
  return { page, limit, offset: (page - 1) * limit };
}

/** Runs a handler; a bad parameter becomes a 400, anything else a logged 500. */
async function guard(reply: FastifyReply, message: string, run: () => Promise<any>) {
  try {
    return await run();
  } catch (e) {
    if (e instanceof BadRequest) return reply.status(400).send({ success: false, message: e.message });
    return fail(reply, e, message, MIGRATION);
  }
}

function userId(req: FastifyRequest): string {
  const { id } = req.params as { id: string };
  if (!UUID_RE.test(id)) throw new BadRequest('Invalid user id.');
  return id;
}

const notFound = (reply: FastifyReply) => reply.status(404).send({ success: false, message: 'User not found.' });

async function userExists(id: string): Promise<boolean> {
  const r = await getDbPool().query('SELECT 1 AS found FROM users WHERE id = $1', [id]);
  return r.rows.length > 0;
}

/* ------------------------------------------------------------------ */
/* Users                                                               */
/* ------------------------------------------------------------------ */

// Owned businesses and last activity are grouped once per user and joined, never looked up row by row.
const BUSINESS_JOIN = `
  LEFT JOIN (SELECT owner_id, COUNT(*)::int AS n FROM business_profile GROUP BY owner_id) b ON b.owner_id = u.id`;
const ACTIVITY_JOIN = `
  LEFT JOIN (
    SELECT user_id, MAX(at) AS at FROM (
      SELECT user_id, MAX(created_at) AS at FROM activity_logs GROUP BY user_id
      UNION ALL
      SELECT user_id, MAX(created_at) FROM user_login_events WHERE success GROUP BY user_id
      UNION ALL
      SELECT user_id, MAX(last_login_at) FROM team_members GROUP BY user_id
    ) seen GROUP BY user_id
  ) a ON a.user_id = u.id`;
const FROM_USERS = `FROM users u ${BUSINESS_JOIN} ${ACTIVITY_JOIN}`;
const IS_ACTIVE = `COALESCE(a.at >= NOW() - INTERVAL '${ACTIVE_DAYS} days', FALSE)`;

// OTP sign-up is the only thing that sets a phone number and Google sign-in the only thing that sets an
// email (auth.controller.ts), so each one is both the login method and proof that it was verified.
const HAS_PHONE = `COALESCE(u.phone_number, '') <> ''`;
const HAS_EMAIL = `COALESCE(u.email, '') <> ''`;

const USER_SELECT = `
  u.id, u.full_name, u.email, u.phone_number, u.created_at,
  COALESCE(b.n, 0) AS businesses, a.at AS last_active, ${IS_ACTIVE} AS is_active`;

const USER_SORT: Record<string, string> = {
  name: 'LOWER(u.full_name)',
  registeredAt: 'u.created_at',
  businesses: 'COALESCE(b.n, 0)',
  lastActive: 'a.at',
  status: IS_ACTIVE,
};

const YES_NO = ['true', 'false'] as const;

export function buildUserListQuery(q: Query) {
  const w = new Where();

  const term = text(q, 'q').slice(0, 100);
  if (term) {
    const { pattern, phoneLike } = likeSearch(term);
    w.add(phoneLike
      ? `regexp_replace(COALESCE(u.phone_number, ''), '[^0-9]', '', 'g') LIKE ?`
      : `(u.full_name ILIKE ? OR u.email ILIKE ?)`, pattern);
  }

  const status = oneOf(q, 'status', ['active', 'inactive']);
  if (status) w.add(status === 'active' ? IS_ACTIVE : `NOT ${IS_ACTIVE}`);

  const hasBusiness = oneOf(q, 'hasBusiness', YES_NO);
  if (hasBusiness) w.add(hasBusiness === 'true' ? 'b.n IS NOT NULL' : 'b.n IS NULL');

  const method = oneOf(q, 'loginMethod', ['phone', 'google']);
  if (method) w.add(method === 'phone' ? HAS_PHONE : `NOT ${HAS_PHONE}`);

  const email = oneOf(q, 'emailVerified', YES_NO);
  if (email) w.add(email === 'true' ? HAS_EMAIL : `NOT ${HAS_EMAIL}`);

  const phone = oneOf(q, 'phoneVerified', YES_NO);
  if (phone) w.add(phone === 'true' ? HAS_PHONE : `NOT ${HAS_PHONE}`);

  const lastActive = oneOf(q, 'lastActive', ['today', '7d', '30d', 'never']);
  if (lastActive === 'today') w.add(`a.at >= ${TODAY}`);
  if (lastActive === '7d') w.add(`a.at >= NOW() - INTERVAL '7 days'`);
  if (lastActive === '30d') w.add(`a.at >= NOW() - INTERVAL '30 days'`);
  if (lastActive === 'never') w.add('a.at IS NULL');

  dayRange(w, 'u.created_at', day(q, 'registeredFrom'), day(q, 'registeredTo'));

  const sortBy = oneOf(q, 'sortBy', Object.keys(USER_SORT)) || 'registeredAt';
  const dir = oneOf(q, 'sortDir', ['asc', 'desc']) === 'asc' ? 'ASC' : 'DESC';
  return { where: w.sql, params: w.params, orderBy: `ORDER BY ${USER_SORT[sortBy]} ${dir} NULLS LAST, u.id`, ...paging(q) };
}

export function shapeUser(r: any) {
  const phone = r.phone_number || null;
  const email = r.email || null;
  return {
    id: r.id,
    name: r.full_name || null,
    email,
    phone,
    businesses: r.businesses,
    registeredAt: r.created_at,
    lastActive: r.last_active || null,
    status: r.is_active ? 'ACTIVE' : 'INACTIVE',
    loginMethod: phone ? 'Phone' : 'Google',
    emailVerified: !!email,
    phoneVerified: !!phone,
  };
}

// GET /admin/users
export async function listUsersHandler(req: FastifyRequest, reply: FastifyReply) {
  return guard(reply, 'Could not load users.', async () => {
    const f = buildUserListQuery((req.query || {}) as Query);
    const pool = getDbPool();
    const [rows, count, summary] = await Promise.all([
      pool.query(`SELECT ${USER_SELECT} ${FROM_USERS} ${f.where} ${f.orderBy} LIMIT ${f.limit} OFFSET ${f.offset}`, f.params),
      pool.query(`SELECT COUNT(*)::int AS n ${FROM_USERS} ${f.where}`, f.params),
      pool.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE ${IS_ACTIVE})::int AS active,
                COUNT(*) FILTER (WHERE u.created_at >= NOW() - INTERVAL '30 days')::int AS new_users
           FROM users u ${ACTIVITY_JOIN}`
      ),
    ]);
    const s = summary.rows[0];
    return reply.send({
      success: true,
      page: f.page,
      limit: f.limit,
      total: count.rows[0].n,
      summary: { total: s.total, active: s.active, newUsers: s.new_users },
      data: rows.rows.map(shapeUser),
    });
  });
}

// GET /admin/users/:id
export async function getUserHandler(req: FastifyRequest, reply: FastifyReply) {
  return guard(reply, 'Could not load this user.', async () => {
    const id = userId(req);
    const pool = getDbPool();
    const userRes = await pool.query(`SELECT ${USER_SELECT} ${FROM_USERS} WHERE u.id = $1`, [id]);
    if (!userRes.rows.length) return notFound(reply);

    const count = (table: string, extra = '') =>
      `(SELECT COUNT(*)::int FROM ${table} t WHERE t.business_id IN (SELECT id FROM owned) AND COALESCE(t.is_deleted, 0) = 0 ${extra})`;
    const [stats, activity, logins] = await Promise.all([
      pool.query(
        `WITH owned AS (SELECT id FROM business_profile WHERE owner_id = $1)
         SELECT ${count('sales_orders')} AS sales, ${count('purchase_orders')} AS purchases,
                ${count('items')} AS items, ${count('parties')} AS parties,
                ${count('payments', 'AND COALESCE(t.is_payment_out, 0) = 0')} AS payments_in,
                ${count('payments', 'AND t.is_payment_out = 1')} AS payments_out`,
        [id]
      ),
      pool.query(`SELECT * ${FROM_ACTIVITY} WHERE l.user_id = $1 ORDER BY l.created_at DESC, l.id LIMIT 4`, [id]),
      pool.query(`SELECT ${LOGIN_SELECT} FROM user_login_events e WHERE e.user_id = $1 ORDER BY e.created_at DESC, e.id LIMIT 3`, [id]),
    ]);
    const s = stats.rows[0];
    const user = shapeUser(userRes.rows[0]);
    return reply.send({
      success: true,
      data: {
        ...user,
        stats: {
          businesses: user.businesses, sales: s.sales, purchases: s.purchases, items: s.items, parties: s.parties,
          paymentsIn: s.payments_in, paymentsOut: s.payments_out,
        },
        recentActivity: activity.rows.map(shapeActivity),
        recentLogins: logins.rows.map(shapeLogin),
      },
    });
  });
}

// GET /admin/users/:id/businesses   (owned businesses; a user has few, so the list is not paged)
export async function listUserBusinessesHandler(req: FastifyRequest, reply: FastifyReply) {
  return guard(reply, 'Could not load businesses.', async () => {
    const id = userId(req);
    if (!(await userExists(id))) return notFound(reply);
    const res = await getDbPool().query(
      `SELECT id, business_name, email, business_category, business_type, city, created_at, COALESCE(is_blocked, FALSE) AS is_blocked
         FROM business_profile WHERE owner_id = $1 ORDER BY created_at DESC, id`,
      [id]
    );
    const stats = await statsFor(res.rows.map((r: any) => r.id));
    return reply.send({
      success: true,
      total: res.rows.length,
      data: res.rows.map((r: any) => {
        const s = stats.get(r.id)!;
        return {
          id: r.id,
          name: r.business_name,
          email: r.email || null,
          category: r.business_category || null,
          businessType: r.business_type || null,
          city: r.city || null,
          status: r.is_blocked ? 'BLOCKED' : 'ACTIVE',
          createdAt: r.created_at,
          lastActive: s.lastActive,
          counts: { sales: s.sales, purchases: s.purchases, items: s.items, parties: s.parties, team: s.team, payments: s.payments },
        };
      }),
    });
  });
}

/* ------------------------------------------------------------------ */
/* Activity history                                                    */
/* ------------------------------------------------------------------ */

export const ACTIVITY_TYPES = ['sale', 'purchase', 'payment', 'team', 'other'] as const;

// Titles this API writes itself. Any other stored title may contain customer text, so it is replaced by a general one.
const SAFE_TITLES = [
  'Item Sold', 'Sale Updated', 'Item Purchased', 'Purchase Updated', 'Payment In', 'Payment Out',
  'Team Member Joined', 'Team Member Updated', 'Team Member Removed', 'Team Member Deleted',
  'Member Activated', 'Member Deactivated', 'Invitation Accepted', 'Invitation Rejected', 'Role Created', 'Role Updated',
];
const TYPE_SQL = `CASE
    WHEN x.module ILIKE 'payment%' OR x.title IN ('Payment In', 'Payment Out') THEN 'payment'
    WHEN x.module ILIKE 'purchase%' OR x.activity_type ILIKE '%purchase%' THEN 'purchase'
    WHEN x.module ILIKE 'sale%' OR x.activity_type IN ('itemSold', 'saleUpdated') THEN 'sale'
    WHEN x.activity_type = 'team_management' OR x.title ILIKE '%member%' OR x.title ILIKE 'role %' THEN 'team'
    ELSE 'other' END`;
const FROM_ACTIVITY = `
  FROM (
    SELECT y.id, y.user_id, y.business_id, y.created_at, y.type,
           CASE WHEN y.title IN (${SAFE_TITLES.map((t) => `'${t}'`).join(', ')}) THEN y.title
                WHEN y.type = 'sale' THEN 'Sale recorded' WHEN y.type = 'purchase' THEN 'Purchase recorded'
                WHEN y.type = 'payment' THEN 'Payment recorded' WHEN y.type = 'team' THEN 'Team change'
                ELSE 'Other activity' END AS title,
           bp.business_name AS business
      FROM (SELECT x.id, x.user_id, x.business_id, x.created_at, x.title, ${TYPE_SQL} AS type FROM activity_logs x) y
      LEFT JOIN business_profile bp ON bp.id = y.business_id
  ) l`;

const shapeActivity = (r: any) => ({
  id: r.id, type: r.type, title: r.title, business: r.business || null, businessId: r.business_id || null, date: r.created_at,
});

export function buildActivityFilter(id: string, q: Query) {
  const w = new Where();
  w.add('l.user_id = ?', id);
  const term = text(q, 'q').slice(0, 100);
  if (term) w.add('(l.title ILIKE ? OR l.business ILIKE ?)', likeSearch(term, false).pattern);
  const types = manyOf(q, 'types', ACTIVITY_TYPES);
  if (types.length) w.add('l.type = ANY(?::text[])', types);
  const businessId = text(q, 'businessId');
  if (businessId) {
    if (!UUID_RE.test(businessId)) throw new BadRequest('Invalid businessId.');
    w.add('l.business_id = ?', businessId);
  }
  dayRange(w, 'l.created_at', day(q, 'from'), day(q, 'to'));
  const dir = oneOf(q, 'sort', ['latest', 'oldest']) === 'oldest' ? 'ASC' : 'DESC';
  return { where: w.sql, params: w.params, orderBy: `ORDER BY l.created_at ${dir}, l.id`, ...paging(q) };
}

// GET /admin/users/:id/activity
export async function listUserActivityHandler(req: FastifyRequest, reply: FastifyReply) {
  return guard(reply, 'Could not load activity history.', async () => {
    const id = userId(req);
    const f = buildActivityFilter(id, (req.query || {}) as Query);
    if (!(await userExists(id))) return notFound(reply);
    const pool = getDbPool();
    const [rows, count, summary, businesses] = await Promise.all([
      pool.query(`SELECT * ${FROM_ACTIVITY} ${f.where} ${f.orderBy} LIMIT ${f.limit} OFFSET ${f.offset}`, f.params),
      pool.query(`SELECT COUNT(*)::int AS n ${FROM_ACTIVITY} ${f.where}`, f.params),
      pool.query(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE created_at >= ${TODAY})::int AS today
           FROM activity_logs WHERE user_id = $1`,
        [id]
      ),
      pool.query(
        `SELECT id, business_name FROM business_profile
          WHERE id IN (SELECT business_id FROM activity_logs WHERE user_id = $1) ORDER BY business_name, id`,
        [id]
      ),
    ]);
    return reply.send({
      success: true,
      page: f.page,
      limit: f.limit,
      total: count.rows[0].n,
      summary: { total: summary.rows[0].total, today: summary.rows[0].today },
      businesses: businesses.rows.map((b: any) => ({ id: b.id, name: b.business_name })),
      data: rows.rows.map(shapeActivity),
    });
  });
}

/* ------------------------------------------------------------------ */
/* Login history                                                       */
/* ------------------------------------------------------------------ */

const LOGIN_SELECT = 'e.id, e.method, e.success, e.failure_reason, e.ip, e.device, e.platform, e.os, e.browser, e.created_at';

const shapeLogin = (r: any) => ({
  id: r.id,
  method: r.method,
  status: r.success ? 'Success' : 'Failed',
  failureReason: r.failure_reason || null,
  device: r.device || null,
  platform: r.platform || null,
  os: r.os || null,
  browser: r.browser || null,
  ip: r.ip || null,
  date: r.created_at,
});

export function buildLoginFilter(id: string, q: Query) {
  const w = new Where();
  w.add('e.user_id = ?', id);
  const term = text(q, 'q').slice(0, 100);
  if (term) {
    w.add('(e.method ILIKE ? OR e.device ILIKE ? OR e.platform ILIKE ? OR e.os ILIKE ? OR e.browser ILIKE ? OR e.ip ILIKE ?)',
      likeSearch(term, false).pattern);
  }
  const methods = manyOf(q, 'methods', ['Phone', 'Google']);
  if (methods.length) w.add('e.method = ANY(?::text[])', methods);
  const status = oneOf(q, 'status', ['success', 'failed']);
  if (status) w.add(status === 'success' ? 'e.success' : 'NOT e.success');
  const platform = oneOf(q, 'platform', ['Mobile App', 'Web']);
  if (platform) w.add('e.platform = ?', platform);
  const device = oneOf(q, 'device', ['Android', 'iPhone', 'iPad', 'Windows', 'Mac', 'Linux']);
  if (device) w.add('e.device = ?', device);
  dayRange(w, 'e.created_at', day(q, 'from'), day(q, 'to'));
  const dir = oneOf(q, 'sort', ['latest', 'oldest']) === 'oldest' ? 'ASC' : 'DESC';
  return { where: w.sql, params: w.params, orderBy: `ORDER BY e.created_at ${dir}, e.id`, ...paging(q) };
}

// GET /admin/users/:id/logins
export async function listUserLoginsHandler(req: FastifyRequest, reply: FastifyReply) {
  return guard(reply, 'Could not load login history.', async () => {
    const id = userId(req);
    const f = buildLoginFilter(id, (req.query || {}) as Query);
    if (!(await userExists(id))) return notFound(reply);
    const pool = getDbPool();
    const [rows, count, summary] = await Promise.all([
      pool.query(`SELECT ${LOGIN_SELECT} FROM user_login_events e ${f.where} ${f.orderBy} LIMIT ${f.limit} OFFSET ${f.offset}`, f.params),
      pool.query(`SELECT COUNT(*)::int AS n FROM user_login_events e ${f.where}`, f.params),
      pool.query(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE success)::int AS success,
                COUNT(*) FILTER (WHERE NOT success)::int AS failed, MAX(created_at) FILTER (WHERE success) AS last_login
           FROM user_login_events WHERE user_id = $1`,
        [id]
      ),
    ]);
    const s = summary.rows[0];
    return reply.send({
      success: true,
      page: f.page,
      limit: f.limit,
      total: count.rows[0].n,
      summary: { total: s.total, success: s.success, failed: s.failed, lastLogin: s.last_login || null },
      data: rows.rows.map(shapeLogin),
    });
  });
}
