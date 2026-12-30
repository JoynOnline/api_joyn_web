import type { FastifyRequest, FastifyReply } from 'fastify';
import { createHmac, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
const deriveKey = promisify(scrypt);
import { getDbPool } from '../db/connection.js';
import { adminConfig } from '../config/admin.config.js';
import { listLogFiles, readRecentLogs, type LogType } from '../diagnostics/boot-log.js';
import { log } from '../logger/logger.js';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(reply: FastifyReply, error: any, fallback: string) {
  log.error({ err: error, fallback }, 'admin.request_failed');
  // 42703 = undefined column, 42P01 = undefined table -> the phase 13 migration has not been run
  if (error?.code === '42703' || error?.code === '42P01') {
    return reply.status(500).send({ success: false, message: 'Database is not ready for the admin panel. Run: node migrate_admin_phase13.cjs' });
  }
  return reply.status(500).send({ success: false, message: fallback });
}

/* ------------------------------------------------------------------ */
/* Login: email + password + mandatory authenticator code               */
/* ------------------------------------------------------------------ */

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, hashHex] = stored.split(':');
  if (scheme !== 'scrypt' || !/^[a-f0-9]{32}$/i.test(saltHex || '') || !/^[a-f0-9]{64}$/i.test(hashHex || '')) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = (await deriveKey(password, Buffer.from(saltHex, 'hex'), expected.length)) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of input.replace(/=+$/, '').toUpperCase()) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error('Invalid base32 secret');
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function totpAt(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

function totpMatches(code: string, base32Secret: string): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const secret = base32Decode(base32Secret);
  const step = Math.floor(Date.now() / 30000);
  let ok = false;
  for (const drift of [-1, 0, 1]) {
    const a = Buffer.from(totpAt(secret, step + drift));
    if (timingSafeEqual(a, Buffer.from(code))) ok = true; // no early exit: constant time
  }
  return ok;
}

export async function adminLoginHandler(req: FastifyRequest, reply: FastifyReply) {
  const { email, password, code } = (req.body || {}) as { email?: string; password?: string; code?: string };
  const admin = adminConfig;

  if (!admin.ready) {
    return reply.status(503).send({ success: false, message: 'Admin sign-in is not set up on the server yet.' });
  }
  if (typeof email !== 'string' || typeof password !== 'string' || typeof code !== 'string' || !email || !password || email.length > 254 || password.length > 256 || !/^\d{6}$/.test(code)) {
    return reply.status(400).send({ success: false, message: 'Email, password and a six-digit authenticator code are required.' });
  }

  const emailOk = email.trim().toLowerCase() === admin.email;
  const passOk = await passwordMatches(password, admin.passwordHash); // always run, so timing does not reveal the email
  if (!emailOk || !passOk) {
    return reply.status(401).send({ success: false, message: 'Wrong email or password.' });
  }

  if (!totpMatches(code, admin.totpSecret)) {
    return reply.status(401).send({ success: false, message: 'Wrong or expired two-factor code.' });
  }

  try {
    await getDbPool().query(
      'INSERT INTO admin_audit_logs (admin_email, action, target, ip) VALUES ($1,$2,$3,$4)',
      [admin.email, 'Signed in', '-', req.ip]
    );
  } catch (e) {
    return fail(reply, e, 'Admin sign-in is unavailable.');
  }

  const accessToken = await (reply as any).adminJwtSign(
    { role: 'superadmin', email: admin.email, name: admin.name },
    { expiresIn: admin.sessionExpiresIn }
  );

  return reply.send({
    success: true,
    accessToken,
    admin: { name: admin.name, email: admin.email, twoFa: !!admin.totpSecret },
  });
}

export async function adminMeHandler(req: FastifyRequest, reply: FastifyReply) {
  const u = (req as any).user;
  return reply.send({ success: true, admin: { name: u.name, email: u.email } });
}

/* ------------------------------------------------------------------ */
/* Businesses (tenants)                                                */
/* ------------------------------------------------------------------ */

type Stat = { sales: number; purchases: number; items: number; parties: number; team: number; lastActive: Date | null };

/** Counts for a page of businesses. Counts only: never invoice, item or party contents. */
async function statsFor(ids: string[]): Promise<Map<string, Stat>> {
  const out = new Map<string, Stat>();
  for (const id of ids) out.set(id, { sales: 0, purchases: 0, items: 0, parties: 0, team: 0, lastActive: null });
  if (!ids.length) return out;
  const pool = getDbPool();

  const grouped = (table: string) =>
    pool.query(
      `SELECT business_id, COUNT(*)::int AS n, MAX(COALESCE(updated_at, created_at)) AS last
         FROM ${table} WHERE business_id = ANY($1::uuid[]) AND COALESCE(is_deleted, 0) = 0 GROUP BY business_id`,
      [ids]
    );

  const [sales, purchases, items, parties, payments, team] = await Promise.all([
    grouped('sales_orders'),
    grouped('purchase_orders'),
    grouped('items'),
    grouped('parties'),
    grouped('payments'),
    pool.query(
      `SELECT business_id, COUNT(*)::int AS n FROM team_members WHERE business_id = ANY($1::uuid[]) GROUP BY business_id`,
      [ids]
    ),
  ]);

  const bump = (s: Stat, d: Date | null) => { if (d && (!s.lastActive || d > s.lastActive)) s.lastActive = d; };
  const fill = (rows: any[], key: 'sales' | 'purchases' | 'items' | 'parties') =>
    rows.forEach((r: any) => { const s = out.get(r.business_id); if (s) { s[key] = r.n; bump(s, r.last); } });
  fill(sales.rows, 'sales');
  fill(purchases.rows, 'purchases');
  fill(items.rows, 'items');
  fill(parties.rows, 'parties');
  payments.rows.forEach((r: any) => { const s = out.get(r.business_id); if (s) bump(s, r.last); });
  team.rows.forEach((r: any) => { const s = out.get(r.business_id); if (s) s.team = r.n; });
  return out;
}

const statusOf = (blocked: boolean) => (blocked ? 'BLOCKED' : 'ACTIVE');

function shapeRow(r: any, s: Stat) {
  return {
    id: r.id,
    name: r.business_name,
    businessType: r.business_type || null,
    category: r.business_category || null,
    gst: r.gst_number || null,
    phone: r.phone1 || r.owner_phone || null,
    email: r.business_email || null,
    city: r.city || null,
    state: r.state || null,
    joined: r.created_at,
    status: statusOf(r.is_blocked),
    owner: {
      id: r.owner_user_id || null,
      name: r.owner_name || r.owner_full_name || null,
      phone: r.owner_phone || null,
      email: r.owner_email || null,
    },
    counts: { sales: s.sales, purchases: s.purchases, invoices: s.sales + s.purchases, items: s.items, parties: s.parties, team: s.team },
    lastActive: s.lastActive,
  };
}

const ROW_SELECT = `
  b.id, b.business_name, b.owner_name, b.gst_number, b.business_type, b.business_category,
  b.phone1, b.email AS business_email, b.city, b.state, b.created_at,
  COALESCE(b.is_blocked, false) AS is_blocked,
  u.id AS owner_user_id, u.full_name AS owner_full_name, u.phone_number AS owner_phone, u.email AS owner_email`;

export async function listTenantsHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { q = '', status = 'all', page = '1', limit = '20' } = (req.query || {}) as Record<string, string>;
    const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const pg = Math.min(Math.max(parseInt(page, 10) || 1, 1), 1000000);
    const pool = getDbPool();

    const where: string[] = [];
    const params: any[] = [];

    const term = String(q).trim().slice(0, 100);
    if (term) {
      // Phone-like searches ("+91 98125-82105") are compared on digits only
      const phoneLike = /^[\d\s+()-]+$/.test(term) && term.replace(/\D/g, '').length >= 3;
      let needle = phoneLike ? term.replace(/\D/g, '') : term;
      if (phoneLike && needle.length > 10 && needle.startsWith('91')) needle = needle.slice(2);
      params.push('%' + needle.replace(/[\\%_]/g, (m) => '\\' + m) + '%');
      const p = '$' + params.length;
      where.push(
        phoneLike
          ? `(regexp_replace(COALESCE(b.phone1,''), '[^0-9]', '', 'g') ILIKE ${p} OR regexp_replace(COALESCE(u.phone_number,''), '[^0-9]', '', 'g') ILIKE ${p})`
          : `(b.business_name ILIKE ${p} OR b.owner_name ILIKE ${p} OR u.full_name ILIKE ${p} OR b.gst_number ILIKE ${p}
              OR b.email ILIKE ${p} OR u.email ILIKE ${p} OR b.city ILIKE ${p})`
      );
    }
    if (String(status).toLowerCase() === 'blocked') where.push('COALESCE(b.is_blocked, false) = true');
    if (String(status).toLowerCase() === 'active') where.push('COALESCE(b.is_blocked, false) = false');
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const base = `FROM business_profile b LEFT JOIN users u ON u.id = b.owner_id ${whereSql}`;
    const [rowsRes, countRes, sumRes] = await Promise.all([
      pool.query(`SELECT ${ROW_SELECT} ${base} ORDER BY b.created_at DESC, b.id DESC LIMIT ${lim} OFFSET ${(pg - 1) * lim}`, params),
      pool.query(`SELECT COUNT(*)::int AS n ${base}`, params),
      pool.query(`SELECT
        (SELECT COUNT(*)::int FROM business_profile) AS total,
        (SELECT COUNT(*)::int FROM business_profile WHERE COALESCE(is_blocked, false)) AS blocked,
        (SELECT COUNT(*)::int FROM business_profile WHERE created_at >= NOW() - INTERVAL '7 days') AS new_week,
        (SELECT COUNT(*)::int FROM users) AS users`),
    ]);

    const stats = await statsFor(rowsRes.rows.map((r: any) => r.id));
    const sum = sumRes.rows[0];
    return reply.send({
      success: true,
      page: pg,
      limit: lim,
      total: countRes.rows[0].n,
      summary: { businesses: sum.total, blocked: sum.blocked, active: sum.total - sum.blocked, newThisWeek: sum.new_week, users: sum.users },
      data: rowsRes.rows.map((r: any) => shapeRow(r, stats.get(r.id)!)),
    });
  } catch (e) {
    return fail(reply, e, 'Could not load businesses.');
  }
}

export async function getTenantHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.status(400).send({ success: false, message: 'Invalid business id.' });
    const pool = getDbPool();

    const bizRes = await pool.query(
      `SELECT ${ROW_SELECT}, b.address, b.pincode, b.website, b.phone2, b.books_start_date, b.blocked_at,
              u.is_verified AS owner_verified, u.created_at AS owner_joined,
              (u.fcm_device_token IS NOT NULL AND u.fcm_device_token <> '') AS owner_push
         FROM business_profile b LEFT JOIN users u ON u.id = b.owner_id WHERE b.id = $1`,
      [id]
    );
    if (!bizRes.rows.length) return reply.status(404).send({ success: false, message: 'Business not found.' });
    const r = bizRes.rows[0];

    const [stats, extra, teamRes, backupRes] = await Promise.all([
      statsFor([id]),
      pool.query(
        `SELECT (SELECT COUNT(*)::int FROM payments WHERE business_id = $1 AND COALESCE(is_deleted,0) = 0) AS payments,
                (SELECT COUNT(*)::int FROM expenses WHERE business_id = $1 AND COALESCE(is_deleted,0) = 0) AS expenses`,
        [id]
      ),
      pool.query(
        `SELECT tm.id, tm.name, tm.phone, tm.email, tm.is_active, tm.last_login_at, tm.created_at,
                COALESCE(ro.name, 'Staff') AS role,
                (u.fcm_device_token IS NOT NULL AND u.fcm_device_token <> '') AS push
           FROM team_members tm
           LEFT JOIN roles ro ON ro.id = tm.role_id
           LEFT JOIN users u ON u.id = tm.user_id
          WHERE tm.business_id = $1 ORDER BY tm.created_at ASC`,
        [id]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS n, COALESCE(SUM(file_size_bytes),0)::bigint AS bytes, MAX(created_at) AS last_at,
                (SELECT device_name FROM cloud_backups WHERE business_id = $1 ORDER BY created_at DESC LIMIT 1) AS last_device
           FROM cloud_backups WHERE business_id = $1`,
        [id]
      ).catch((e: any) => { if (e?.code === '42P01') return { rows: [] as any[] }; throw e; }), // absent table only
    ]);

    const s = stats.get(id)!;
    const b = backupRes.rows[0];
    return reply.send({
      success: true,
      data: {
        ...shapeRow(r, s),
        phone2: r.phone2 || null,
        website: r.website || null,
        address: r.address || null,
        pincode: r.pincode || null,
        booksStart: r.books_start_date || null,
        blockedAt: r.blocked_at || null,
        owner: {
          id: r.owner_user_id || null,
          name: r.owner_name || r.owner_full_name || null,
          phone: r.owner_phone || null,
          email: r.owner_email || null,
          verified: r.owner_verified === true,
          joined: r.owner_joined || null,
          pushDevice: r.owner_push === true,
        },
        counts: { ...shapeRow(r, s).counts, payments: extra.rows[0].payments, expenses: extra.rows[0].expenses },
        backup: b ? { count: b.n, bytes: Number(b.bytes), lastAt: b.last_at, lastDevice: b.last_device || null } : null,
        team: teamRes.rows.map((t: any) => ({
          id: t.id,
          name: t.name,
          phone: t.phone || null,
          email: t.email || null,
          role: t.role,
          active: t.is_active === 1 || t.is_active === true,
          lastLogin: t.last_login_at || null,
          joined: t.created_at,
          pushDevice: t.push === true,
        })),
      },
    });
  } catch (e) {
    return fail(reply, e, 'Could not load this business.');
  }
}

const VALID_LOG_TYPES = new Set<LogType>(['boot', 'app', 'error']);

export async function listAdminLogsHandler(_req: FastifyRequest, reply: FastifyReply) {
  return reply.send({ success: true, ...listLogFiles() });
}

export async function getAdminLogsHandler(req: FastifyRequest, reply: FastifyReply) {
  const { type } = req.params as { type: string };
  if (!VALID_LOG_TYPES.has(type as LogType)) {
    return reply.status(400).send({
      success: false,
      message: 'Invalid log type. Use one of: boot, app, error.',
    });
  }

  const { lines, level, q } = (req.query || {}) as {
    lines?: string | number;
    level?: string;
    q?: string;
  };

  const data = readRecentLogs(type as LogType, {
    lines: lines !== undefined ? Number(lines) : 100,
    level,
    q,
  });

  return reply.send({ success: true, ...data });
}
