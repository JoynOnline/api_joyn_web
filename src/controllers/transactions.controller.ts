import { FastifyRequest, FastifyReply } from 'fastify';
import { getDbPool } from '../db/connection.js';
import { BusinessAccessContext } from '../middleware/rbac.middleware.js';

// Strict UUID check. common.utils.toValidUuidOrNull hashes ANY string into a UUID,
// which would let malformed ids reach SQL, so it is deliberately not used here.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function strictUuidOrNull(val: unknown): string | null {
  return typeof val === 'string' && UUID_RE.test(val.trim()) ? val.trim() : null;
}

/**
 * Unified Transaction History (read-only).
 *
 * Sales, purchases and payments are kept in their own tables and are returned
 * as individual transactions. An invoice and a payment against it are NOT
 * merged: each row is its own financial event. Nothing here writes to the DB,
 * so existing create/update/delete logic is untouched.
 *
 * Source tables (UAT schema):
 *   sales_orders     -> 'sale'         paid = received_amount
 *   purchase_orders  -> 'purchase'     paid = paid_amount
 *   payments         -> 'payment_in' / 'payment_out'  (is_payment_out = 1)
 */

type TxnKind = 'sale' | 'purchase' | 'payment_in' | 'payment_out';
const ALL_KINDS: TxnKind[] = ['sale', 'purchase', 'payment_in', 'payment_out'];
const PAYMENT_STATUSES = ['paid', 'partial', 'unpaid', 'completed'] as const;
const MAX_LIMIT = 100;

/** Accepts 'sale', 'payment-in', 'payment_in', 'PaymentIn', etc. */
function normalizeKind(raw: unknown): TxnKind | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase().replace(/[-\s]/g, '_');
  if (v === 'sales' || v === 'sale' || v === 'salesorder' || v === 'sales_order') return 'sale';
  if (v === 'purchases' || v === 'purchase' || v === 'purchaseorder' || v === 'purchase_order') return 'purchase';
  if (v === 'payment_in' || v === 'paymentin' || v === 'payment') return 'payment_in';
  if (v === 'payment_out' || v === 'paymentout') return 'payment_out';
  return null;
}

/** Kinds the caller may see, based on their module permissions. */
function permittedKinds(access: BusinessAccessContext): TxnKind[] {
  const kinds: TxnKind[] = [];
  if (access.permissions.accessSales) kinds.push('sale', 'payment_in');
  if (access.permissions.accessPurchase) kinds.push('purchase', 'payment_out');
  return kinds;
}

function toNumber(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? 0));
  return Number.isFinite(n) ? n : 0;
}

function paymentStatusFor(kind: TxnKind, amount: number, paid: number): string {
  if (kind === 'payment_in' || kind === 'payment_out') return 'completed';
  if (paid >= amount) return 'paid';
  if (paid > 0) return 'partial';
  return 'unpaid';
}

function directionFor(kind: TxnKind): 'in' | 'out' {
  return kind === 'sale' || kind === 'payment_in' ? 'in' : 'out';
}

/**
 * Builds the UNION of all three sources with a uniform column set.
 * Every branch is tenant-scoped by business_id and excludes soft-deleted rows.
 * Parameter $1 is always the business id.
 */
const UNIFIED_SOURCE = `
  SELECT 'sale'::text AS kind, s.id, s.invoice_no::text AS reference,
         s.date AS txn_date, s.created_at, s.party_id,
         COALESCE(NULLIF(s.customer_name, ''), 'Cash Customer') AS party_name,
         COALESCE(s.customer_phone, '') AS party_phone,
         COALESCE(s.total_amount, 0) AS amount,
         COALESCE(s.received_amount, 0) AS paid_amount,
         COALESCE(s.payment_mode, s.payment_type, 'Cash') AS payment_mode
    FROM sales_orders s
   WHERE s.business_id = $1 AND COALESCE(s.is_deleted, 0) = 0
  UNION ALL
  SELECT 'purchase'::text, p.id, p.order_no::text, p.date, p.created_at, p.party_id,
         COALESCE(NULLIF(p.party_name, ''), 'Supplier'),
         COALESCE(p.party_phone, ''),
         COALESCE(p.total_amount, 0),
         COALESCE(p.paid_amount, 0),
         COALESCE(p.payment_type, 'Cash')
    FROM purchase_orders p
   WHERE p.business_id = $1 AND COALESCE(p.is_deleted, 0) = 0
  UNION ALL
  SELECT CASE WHEN pay.is_payment_out = 1 THEN 'payment_out' ELSE 'payment_in' END, pay.id,
         pay.receipt_no::text, pay.date, pay.created_at, pay.party_id,
         COALESCE(NULLIF(pay.party_name, ''), 'Party'),
         COALESCE(pay.party_phone, ''),
         COALESCE(pay.received_amount, 0),
         COALESCE(pay.received_amount, 0),
         COALESCE(pay.payment_type, 'Cash')
    FROM payments pay
   WHERE pay.business_id = $1 AND COALESCE(pay.is_deleted, 0) = 0
`;

/** Filters shared by the list query and the count query. */
function buildFilters(q: any, access: BusinessAccessContext) {
  const allowed = permittedKinds(access);
  const params: any[] = [access.businessId];
  const where: string[] = [];
  const add = (sql: string, value: any) => {
    params.push(value);
    where.push(sql.replace('?', `$${params.length}`));
  };

  // Type filter: 'all' or a comma-separated list of kinds.
  let kinds: TxnKind[] = allowed;
  if (q.type && String(q.type).toLowerCase() !== 'all') {
    const requested = String(q.type).split(',').map((t) => normalizeKind(t));
    if (requested.some((k) => k === null)) {
      throw Object.assign(new Error('Invalid transaction type.'), { statusCode: 400 });
    }
    const wanted = requested as TxnKind[];
    const denied = wanted.filter((k) => !allowed.includes(k));
    if (denied.length > 0) {
      throw Object.assign(new Error('Permission denied for the requested transaction type.'), { statusCode: 403 });
    }
    kinds = wanted;
  }
  params.push(kinds);
  where.push(`kind = ANY($${params.length}::text[])`);

  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  for (const key of ['startDate', 'endDate'] as const) {
    if (q[key] !== undefined && q[key] !== '' && !DAY_RE.test(String(q[key]))) {
      throw Object.assign(new Error(`Invalid ${key}. Use YYYY-MM-DD.`), { statusCode: 400 });
    }
  }
  if (q.startDate) add('txn_date >= ?::date', String(q.startDate));
  if (q.endDate) add('txn_date <= ?::date', String(q.endDate));
  if (q.partyId !== undefined && q.partyId !== '') {
    const partyId = strictUuidOrNull(q.partyId);
    if (!partyId) throw Object.assign(new Error('Invalid party id.'), { statusCode: 400 });
    add('party_id = ?', partyId);
  }

  // Party type: 'supplier' = supplier + both, 'customer' = customer + both, 'all'/empty = no filter.
  if (q.partyType && String(q.partyType).toLowerCase() !== 'all') {
    const pt = String(q.partyType).toLowerCase();
    if (pt !== 'supplier' && pt !== 'customer') {
      throw Object.assign(new Error('Invalid party type.'), { statusCode: 400 });
    }
    params.push(pt === 'supplier' ? ['supplier', 'both'] : ['customer', 'both']);
    where.push(
      `party_id IN (SELECT id FROM parties WHERE business_id = $1 AND party_type = ANY($${params.length}::text[]))`
    );
  }

  if (q.paymentStatus && String(q.paymentStatus).toLowerCase() !== 'all') {
    const status = String(q.paymentStatus).toLowerCase();
    if (!(PAYMENT_STATUSES as readonly string[]).includes(status)) {
      throw Object.assign(new Error('Invalid payment status.'), { statusCode: 400 });
    }
    add('payment_status = ?', status);
  }

  // Multi-select: comma-separated, e.g. 'cash,upi'. Sales use payment_mode; purchases/payments use payment_type.
  const modes = String(q.paymentMode || '')
    .split(',')
    .map((m) => m.trim().toLowerCase())
    .filter((m) => m && m !== 'all');
  if (modes.length) {
    params.push(modes);
    where.push(`LOWER(payment_mode) = ANY($${params.length}::text[])`);
  }

  const parseAmount = (key: 'minAmount' | 'maxAmount'): number | null => {
    if (q[key] === undefined || q[key] === '') return null;
    const n = Number(q[key]);
    if (!Number.isFinite(n) || n < 0) {
      throw Object.assign(new Error(`Invalid ${key}.`), { statusCode: 400 });
    }
    return n;
  };
  const min = parseAmount('minAmount');
  const max = parseAmount('maxAmount');
  if (min !== null) add('amount >= ?', min);
  if (max !== null) add('amount <= ?', max);

  // Search: party name, invoice/receipt number (with or without INV-/PUR-/PIN-/POU- prefix),
  // transaction id, and exact amount when the query is a number.
  const rawSearch = String(q.search || '').trim().replace(/^(INV|PUR|PIN|POU)-?/i, '').trim();
  if (rawSearch) {
    const term = `%${rawSearch.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    params.push(term);
    const p = params.length;
    const numeric = rawSearch.replace(/[,\s₹]/g, '');
    if (numeric !== '' && Number.isFinite(Number(numeric))) {
      params.push(Number(numeric));
      where.push(
        `(reference ILIKE $${p} OR party_name ILIKE $${p} OR id::text ILIKE $${p} OR amount = $${params.length})`
      );
    } else {
      where.push(`(reference ILIKE $${p} OR party_name ILIKE $${p} OR id::text ILIKE $${p})`);
    }
  }

  return { params, where };
}

/** Base CTE with the derived payment_status column, used by list and count. */
function baseCte(): string {
  return `
    WITH unified AS (
      SELECT u.*,
             CASE
               WHEN u.kind IN ('payment_in', 'payment_out') THEN 'completed'
               WHEN u.paid_amount >= u.amount THEN 'paid'
               WHEN u.paid_amount > 0 THEN 'partial'
               ELSE 'unpaid'
             END AS payment_status
        FROM (${UNIFIED_SOURCE}) u
    )`;
}

function parsePaging(q: any) {
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(q.limit, 10) || 20));
  return { page, limit, offset: (page - 1) * limit };
}

function mapRow(r: any) {
  const kind = r.kind as TxnKind;
  const amount = toNumber(r.amount);
  const paid = toNumber(r.paid_amount);
  return {
    id: r.id,
    type: kind,
    direction: directionFor(kind),
    reference: r.reference,
    date: r.txn_date, // YYYY-MM-DD (text from to_char)
    createdAt: r.created_at,
    partyId: r.party_id || '',
    partyName: r.party_name,
    partyPhone: r.party_phone,
    amount,
    paidAmount: paid,
    outstandingAmount: Math.max(0, amount - paid),
    paymentStatus: r.payment_status,
    paymentMode: r.payment_mode,
  };
}

export async function getTransactionHistoryHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const access = (req as any).businessAccess as BusinessAccessContext | undefined;
    if (!access) return reply.status(401).send({ success: false, message: 'Business access missing.' });

    const q = req.query as Record<string, any>;
    const { page, limit, offset } = parsePaging(q);
    const { params, where } = buildFilters(q, access);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const pool = getDbPool();

    const listParams = [...params, limit, offset];
    const listSql = `${baseCte()}
      SELECT kind, id, reference, to_char(txn_date, 'YYYY-MM-DD') AS txn_date, created_at,
             party_id, party_name, party_phone, amount, paid_amount, payment_mode, payment_status
        FROM unified
        ${whereSql}
       ORDER BY txn_date DESC, created_at DESC, id DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`;
    const countSql = `${baseCte()} SELECT COUNT(*)::int AS total FROM unified ${whereSql}`;

    const [listRes, countRes] = await Promise.all([
      pool.query(listSql, listParams),
      pool.query(countSql, params),
    ]);
    const total = countRes.rows[0]?.total ?? 0;

    return reply.send({
      success: true,
      transactions: listRes.rows.map(mapRow),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        hasMore: offset + listRes.rows.length < total,
      },
    });
  } catch (error: any) {
    const status = error?.statusCode || 500;
    return reply.status(status).send({
      success: false,
      message: error?.message || 'Failed to fetch transaction history.',
    });
  }
}

export async function getTransactionDetailHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const access = (req as any).businessAccess as BusinessAccessContext | undefined;
    if (!access) return reply.status(401).send({ success: false, message: 'Business access missing.' });

    const { type, id } = req.params as { type: string; id: string };
    const kind = normalizeKind(type);
    if (!kind) return reply.status(400).send({ success: false, message: 'Invalid transaction type.' });
    if (!permittedKinds(access).includes(kind)) {
      return reply.status(403).send({ success: false, message: 'Permission denied for this transaction type.' });
    }
    const txnId = strictUuidOrNull(id);
    if (!txnId) return reply.status(400).send({ success: false, message: 'Invalid transaction id.' });

    const pool = getDbPool();
    const businessId = access.businessId;

    // Row lookup is always scoped to the caller's business.
    let row: any;
    if (kind === 'sale') {
      const r = await pool.query(
        `SELECT s.*, to_char(s.date, 'YYYY-MM-DD') AS txn_date FROM sales_orders s
          WHERE s.id = $1 AND s.business_id = $2 AND COALESCE(s.is_deleted, 0) = 0 LIMIT 1`,
        [txnId, businessId]
      );
      row = r.rows[0];
    } else if (kind === 'purchase') {
      const r = await pool.query(
        `SELECT p.*, to_char(p.date, 'YYYY-MM-DD') AS txn_date FROM purchase_orders p
          WHERE p.id = $1 AND p.business_id = $2 AND COALESCE(p.is_deleted, 0) = 0 LIMIT 1`,
        [txnId, businessId]
      );
      row = r.rows[0];
    } else {
      const r = await pool.query(
        `SELECT pay.*, to_char(pay.date, 'YYYY-MM-DD') AS txn_date FROM payments pay
          WHERE pay.id = $1 AND pay.business_id = $2 AND COALESCE(pay.is_deleted, 0) = 0
            AND pay.is_payment_out = $3 LIMIT 1`,
        [txnId, businessId, kind === 'payment_out' ? 1 : 0]
      );
      row = r.rows[0];
    }

    if (!row) return reply.status(404).send({ success: false, message: 'Transaction not found.' });

    // Business and party details (both tenant-scoped).
    const [bizRes, partyRes] = await Promise.all([
      pool.query(
        `SELECT business_name, address, city, state, pincode, gst_number, phone1, email,
                logo_url, bank_name, account_number, ifsc_code, upi_id
           FROM business_profile WHERE id = $1 LIMIT 1`,
        [businessId]
      ),
      row.party_id
        ? pool.query(
            `SELECT id, name, contact_number, email, address, city, gst_number
               FROM parties WHERE id = $1 AND business_id = $2 LIMIT 1`,
            [row.party_id, businessId]
          )
        : Promise.resolve({ rows: [] as any[] }),
    ]);
    const biz = bizRes.rows[0];
    const party = partyRes.rows[0];

    const amount = toNumber(
      kind === 'sale' || kind === 'purchase' ? row.total_amount : row.received_amount
    );
    const paid = toNumber(
      kind === 'sale' ? row.received_amount : kind === 'purchase' ? row.paid_amount : row.received_amount
    );
    const createdAt = row.created_at;
    const status = paymentStatusFor(kind, amount, paid);

    // Line items only exist on invoices.
    let items: any[] = [];
    let itemsSubtotal = 0;
    let taxTotal = 0;
    let discountTotal = 0;
    if (kind === 'sale' || kind === 'purchase') {
      const raw = typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json;
      items = (Array.isArray(raw) ? raw : []).map((it: any) => {
        const qty = toNumber(it.qty ?? it.quantity ?? 1);
        const rate = toNumber(it.rate ?? it.unitPrice ?? it.price);
        const discount = toNumber(it.discountAmount);
        const taxAmount = toNumber(it.taxAmount);
        const lineSubtotal = qty * rate - discount;
        itemsSubtotal += lineSubtotal;
        taxTotal += taxAmount;
        discountTotal += discount;
        return {
          name: String(it.itemName ?? it.name ?? 'Item'),
          hsnSac: String(it.hsnSac ?? it.hsn_sac ?? it.hsnCode ?? ''),
          unit: String(it.unit ?? ''),
          qty,
          rate,
          discount,
          taxRate: toNumber(it.taxRate ?? it.taxRatePercent),
          taxAmount,
          taxInclusive: it.taxInclusive === 1 || it.taxInclusive === true,
          lineTotal: lineSubtotal + taxAmount,
        };
      });
    }

    const base = mapRow({
      kind,
      id: row.id,
      reference: kind === 'sale' || kind === 'purchase' ? String(row.invoice_no ?? row.order_no) : String(row.receipt_no),
      txn_date: row.txn_date,
      created_at: createdAt,
      party_id: row.party_id,
      party_name:
        party?.name ||
        (kind === 'sale' ? row.customer_name || 'Cash Customer' : row.party_name || (kind === 'purchase' ? 'Supplier' : 'Party')),
      party_phone: party?.contact_number || row.customer_phone || row.party_phone || '',
      amount,
      paid_amount: paid,
      payment_mode: row.payment_mode || row.payment_type || 'Cash',
      payment_status: status,
    });

    return reply.send({
      success: true,
      transaction: {
        ...base,
        typeLabel: kind === 'sale' ? 'Sale' : kind === 'purchase' ? 'Purchase' : kind === 'payment_in' ? 'Payment In' : 'Payment Out',
        // Payment rows have no invoice link in the schema, so no related invoice is returned.
        paymentType: row.payment_type || null,
        paymentReference: kind === 'payment_in' || kind === 'payment_out' ? String(row.receipt_no) : null,
        stateOfSupply: row.state_of_supply || '',
        description: row.description || '',
        termsAndConditions: row.terms_and_conditions || '',
        party: party
          ? {
              id: party.id,
              name: party.name,
              phone: party.contact_number || '',
              email: party.email || '',
              address: [party.address, party.city].filter(Boolean).join(', '),
              gstin: party.gst_number || '',
            }
          : {
              id: '',
              name: base.partyName,
              phone: base.partyPhone,
              email: '',
              address: '',
              gstin: '',
            },
        business: biz
          ? {
              name: biz.business_name,
              address: [biz.address, biz.city, biz.state, biz.pincode].filter(Boolean).join(', '),
              gstin: biz.gst_number || '',
              phone: biz.phone1 || '',
              email: biz.email || '',
              logoUrl: biz.logo_url || '',
              bankName: biz.bank_name || '',
              accountNumber: biz.account_number || '',
              ifscCode: biz.ifsc_code || '',
              upiId: biz.upi_id || '',
            }
          : null,
        items,
        financials: {
          itemsSubtotal,
          discountTotal,
          taxTotal,
          total: amount,
          paid,
          outstanding: Math.max(0, amount - paid),
        },
      },
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to fetch transaction.' });
  }
}
