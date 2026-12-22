import { toValidUuidOrNull } from './common.utils.js';

/**
 * Shared helpers for the EDIT / UPDATE endpoints.
 * Purely additive: nothing in here changes how create/list/delete behave.
 */

type Queryable = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };

/* ------------------------------------------------------------------ */
/* Column detection: lets handlers write optional columns only when the */
/* migration that adds them has been run, so a missing migration never  */
/* turns an edit into a 500.                                            */
/* ------------------------------------------------------------------ */
const colCache = new Map<string, { at: number; cols: Set<string> }>();
const COL_TTL_MS = 60_000;

export async function tableCols(db: Queryable, table: string): Promise<Set<string>> {
  const hit = colCache.get(table);
  if (hit && Date.now() - hit.at < COL_TTL_MS) return hit.cols;
  const res = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
    [table]
  );
  const cols = new Set<string>(res.rows.map((r: any) => String(r.column_name)));
  colCache.set(table, { at: Date.now(), cols });
  return cols;
}

/** Business the request is scoped to (set by verifyBusinessAccess, else header/query). */
export function bizIdOf(req: any): string | undefined {
  return req?.businessAccess?.businessId || req?.headers?.['x-business-id'] || req?.query?.businessId || undefined;
}

/* ------------------------------------------------------------------ */
/* Validated partial-update builder                                     */
/* ------------------------------------------------------------------ */
export interface FieldSpec {
  col: string;
  keys: string[];                 // accepted body keys, first one present wins
  label: string;                  // used in error messages
  kind: 'text' | 'num' | 'int' | 'bool01';
  max?: number;                   // text: max length
  min?: number;                   // num/int: minimum
  allowEmpty?: boolean;           // text: '' is a real value (clears the field)
  nullClears?: boolean;           // explicit null sets the column to NULL (otherwise null == "not provided")
  required?: boolean;             // provided value must not be blank
  trim?: boolean;                 // default true for text
  upper?: boolean;
  oneOf?: string[];
}

export interface BuiltUpdate {
  error?: string;
  sets: string[];
  values: any[];
  applied: string[];
}

const MAX_NUM = 9_999_999_999;

export function buildUpdate(cols: Set<string>, specs: FieldSpec[], body: any, startIndex = 1): BuiltUpdate {
  const out: BuiltUpdate = { sets: [], values: [], applied: [] };
  let idx = startIndex;
  const src = body && typeof body === 'object' ? body : {};

  for (const s of specs) {
    const key = s.keys.find((k) => src[k] !== undefined);
    if (key === undefined) continue;
    const raw = src[key];
    let val: any;

    if (raw === null) {
      if (!s.nullClears) continue;
      val = null;
    } else if (s.kind === 'text') {
      let t = String(raw);
      if (s.trim !== false) t = t.trim();
      if (s.upper) t = t.toUpperCase();
      if (t === '') {
        if (s.required) { out.error = `${s.label} is required.`; return out; }
        if (!s.allowEmpty) continue;
      }
      if (s.max && t.length > s.max) { out.error = `${s.label} is too long (max ${s.max} characters).`; return out; }
      if (s.oneOf && t !== '' && !s.oneOf.includes(t)) { out.error = `${s.label} is not a valid value.`; return out; }
      val = t;
    } else if (s.kind === 'bool01') {
      val = raw === true || raw === 1 || raw === '1' || raw === 'true' ? 1 : 0;
    } else {
      if (raw === '') continue;
      const n = Number(raw);
      if (!Number.isFinite(n)) { out.error = `${s.label} must be a number.`; return out; }
      if (s.min !== undefined && n < s.min) { out.error = `${s.label} must be ${s.min} or more.`; return out; }
      if (Math.abs(n) > MAX_NUM) { out.error = `${s.label} is too large.`; return out; }
      val = s.kind === 'int' ? Math.trunc(n) : Math.round(n * 100) / 100;
    }

    if (!cols.has(s.col)) continue; // column not present in this database: ignore silently
    out.sets.push(`${s.col} = $${idx++}`);
    out.values.push(val);
    out.applied.push(s.col);
  }
  return out;
}

/** Standard bookkeeping for edited rows (updated_at always, server_version only if the column exists). */
export function touchSets(cols: Set<string>): string[] {
  const s: string[] = [];
  if (cols.has('updated_at')) s.push('updated_at = CURRENT_TIMESTAMP');
  if (cols.has('server_version')) s.push('server_version = COALESCE(server_version, 1) + 1');
  return s;
}

/* ------------------------------------------------------------------ */
/* Stock effect of an order edit                                        */
/* ------------------------------------------------------------------ */
export function parseItems(raw: any): any[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  return [];
}

/** Quantity exactly as the CREATE handlers read it (qty, default 1), plus the `quantity` alias used by the web. */
export function lineQty(item: any): number {
  const n = parseInt(item?.qty || item?.quantity || 1, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function lineKey(item: any): { key: string; id: string | null; name: string | null } | null {
  const id = toValidUuidOrNull(item?.id || item?.itemId);
  if (id) return { key: 'id:' + id, id, name: null };
  const name = String(item?.itemName || item?.name || '').trim();
  if (name) return { key: 'name:' + name.toLowerCase(), id: null, name };
  return null;
}

/**
 * Applies the NET stock change of replacing `oldItems` with `newItems` in one UPDATE per affected item.
 *  direction 'out' = a sale (stock goes down by qty), 'in' = a purchase (stock goes up by qty).
 * Net deltas avoid the old "reverse then re-apply" pattern, which clamped at 0 and corrupted stock.
 */
export async function applyStockDelta(
  db: Queryable,
  businessId: string,
  oldItems: any[],
  newItems: any[],
  direction: 'out' | 'in',
  itemCols: Set<string>
): Promise<void> {
  const map = new Map<string, { id: string | null; name: string | null; oldQ: number; newQ: number }>();
  const add = (items: any[], which: 'oldQ' | 'newQ') => {
    for (const it of items) {
      const k = lineKey(it);
      if (!k) continue;
      const q = lineQty(it);
      if (q <= 0) continue;
      const e = map.get(k.key) || { id: k.id, name: k.name, oldQ: 0, newQ: 0 };
      e[which] += q;
      map.set(k.key, e);
    }
  };
  add(oldItems, 'oldQ');
  add(newItems, 'newQ');

  const touch = touchSets(itemCols).join(', ');
  for (const e of map.values()) {
    const delta = direction === 'out' ? e.oldQ - e.newQ : e.newQ - e.oldQ;
    if (delta === 0) continue;
    if (e.id) {
      await db.query(`UPDATE items SET stock = stock + $1${touch ? ', ' + touch : ''} WHERE id = $2 AND business_id = $3`, [delta, e.id, businessId]);
    } else if (e.name) {
      await db.query(
        `UPDATE items SET stock = stock + $1${touch ? ', ' + touch : ''} WHERE LOWER(TRIM(name)) = LOWER(TRIM($2)) AND business_id = $3`,
        [delta, e.name, businessId]
      );
    }
  }
}

/* ------------------------------------------------------------------ */
/* Audit log (never allowed to fail the edit)                           */
/* ------------------------------------------------------------------ */
export async function auditLog(
  db: Queryable,
  req: any,
  businessId: string,
  entry: { module: string; action: string; details: string; activityType: string; title: string; subtitle: string; amount: number }
): Promise<void> {
  const user = req?.user;
  if (!user?.userId) return;
  try {
    await db.query('SAVEPOINT audit_sp');
    let memberId: string | null = null;
    let memberName: string | null = null;
    try {
      const cleanPhone = String(user.phone || '').replace(/\D/g, '').slice(-10);
      const m = await db.query(
        `SELECT id, name FROM team_members WHERE business_id = $1 AND (user_id = $2 OR (phone IS NOT NULL AND RIGHT(phone, 10) = $3)) LIMIT 1`,
        [businessId, user.userId, cleanPhone]
      );
      if (m.rows.length) { memberId = m.rows[0].id; memberName = m.rows[0].name; }
    } catch { /* optional */ }
    await db.query(
      `INSERT INTO activity_logs (business_id, user_id, user_name, module, action, details, member_id, member_name, activity_type, title, subtitle, amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [businessId, user.userId, user.phone || 'User', entry.module, entry.action, entry.details, memberId, memberName, entry.activityType, entry.title, entry.subtitle, entry.amount]
    );
    await db.query('RELEASE SAVEPOINT audit_sp');
  } catch {
    try { await db.query('ROLLBACK TO SAVEPOINT audit_sp'); } catch { /* ignore */ }
  }
}
