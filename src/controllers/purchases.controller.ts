import { FastifyRequest, FastifyReply } from 'fastify';
import { getDbPool } from '../db/connection.js';
import { ANALYTICS_EVENTS, getRequestPlatform, moneyValue, recordAnalyticsEvent } from '../services/analytics.service.js';
import { getIstDateString, toDeterministicUuid, toValidUuidOrNull } from '../utils/common.utils.js';
import { applyStockDelta, auditLog, bizIdOf, buildUpdate, FieldSpec, parseItems, tableCols, touchSets } from '../utils/edit.utils.js';

/** Optional purchase columns (added by migrate_purchase_extras.cjs). Written/returned only when the columns exist. */
const PURCHASE_EXTRA_SPECS: FieldSpec[] = [
  { col: 'payment_type', keys: ['paymentType', 'paymentMode'], label: 'Payment type', kind: 'text', max: 30 },
  { col: 'state_of_supply', keys: ['stateOfSupply'], label: 'State of supply', kind: 'text', max: 80, allowEmpty: true },
  { col: 'description', keys: ['description', 'notes'], label: 'Description', kind: 'text', allowEmpty: true },
  { col: 'terms_and_conditions', keys: ['termsAndConditions'], label: 'Terms and conditions', kind: 'text', allowEmpty: true },
  { col: 'tax_mode', keys: ['taxMode'], label: 'Tax mode', kind: 'text', max: 10 },
  { col: 'party_phone', keys: ['partyPhone', 'supplierPhone'], label: 'Party phone', kind: 'text', max: 15, allowEmpty: true },
  { col: 'is_one_time_supplier', keys: ['isOneTimeSupplier', 'isOneTime'], label: 'One-time supplier', kind: 'bool01' },
  { col: 'paid_amount', keys: ['paidAmount', 'amountPaid'], label: 'Paid amount', kind: 'num', min: 0 }
];

function purchaseExtras(row: any) {
  const o: any = {};
  if ('payment_type' in row) o.paymentType = row.payment_type || 'Cash';
  if ('state_of_supply' in row) o.stateOfSupply = row.state_of_supply || '';
  if ('description' in row) o.description = row.description || '';
  if ('terms_and_conditions' in row) o.termsAndConditions = row.terms_and_conditions || '';
  if ('tax_mode' in row) o.taxMode = row.tax_mode || 'excl';
  if ('party_phone' in row) o.partyPhone = row.party_phone || '';
  if ('is_one_time_supplier' in row) o.isOneTimeSupplier = !!row.is_one_time_supplier;
  if ('paid_amount' in row) {
    o.paidAmount = parseFloat(row.paid_amount || 0);
    o.balanceAmount = Math.max(0, parseFloat(row.total_amount || 0) - o.paidAmount);
  }
  return o;
}

async function savePurchaseExtras(db: any, id: string, businessId: string, body: any): Promise<string | undefined> {
  const cols = await tableCols(db, 'purchase_orders');
  const built = buildUpdate(cols, PURCHASE_EXTRA_SPECS, body);
  if (built.error) return built.error;
  if (built.sets.length === 0) return undefined;
  const n = built.values.length;
  await db.query(`UPDATE purchase_orders SET ${built.sets.join(', ')} WHERE id = $${n + 1} AND business_id = $${n + 2}`, [...built.values, id, businessId]);
  return undefined;
}

export async function getPurchaseOrdersHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { businessId } = req.query as { businessId?: string };
    const user = (req as any).user;
    const pool = getDbPool();

    let activeBusinessId = (req as any).businessAccess?.businessId || (req.headers['x-business-id'] as string) || businessId;
    if (!activeBusinessId && user?.userId) {
      const bizRes = await pool.query(
        'SELECT id FROM business_profile WHERE owner_id = $1 ORDER BY created_at ASC LIMIT 1',
        [user.userId]
      );
      if (bizRes.rows.length > 0) activeBusinessId = bizRes.rows[0].id;
    }

    if (!activeBusinessId) {
      return reply.send({ success: true, orders: [] });
    }

    const res = await pool.query(
      `SELECT * FROM purchase_orders WHERE business_id = $1 ORDER BY order_no DESC, created_at DESC LIMIT 200`,
      [activeBusinessId]
    );

    return reply.send({
      success: true,
      orders: res.rows.map((row: any) => ({
        id: row.id,
        businessId: row.business_id,
        orderNo: row.order_no,
        date: getIstDateString(row.date),
        dueDate: row.due_date ? getIstDateString(row.due_date) : '',
        partyName: row.party_name || '',
        partyId: row.party_id || '',
        items: typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json,
        totalAmount: parseFloat(row.total_amount || 0),
        ...purchaseExtras(row),
        createdAt: row.created_at
      }))
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to fetch purchase orders.' });
  }
}

export async function getPurchaseOrderByIdHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    const pool = getDbPool();

    const scopeBiz = bizIdOf(req);
    const res = scopeBiz
      ? await pool.query('SELECT * FROM purchase_orders WHERE id = $1 AND business_id = $2 LIMIT 1', [id, scopeBiz])
      : await pool.query('SELECT * FROM purchase_orders WHERE id = $1 LIMIT 1', [id]);
    if (res.rows.length === 0) {
      return reply.status(404).send({ success: false, message: 'Purchase order not found.' });
    }

    const row = res.rows[0];
    return reply.send({
      success: true,
      order: {
        id: row.id,
        businessId: row.business_id,
        orderNo: row.order_no,
        date: getIstDateString(row.date),
        dueDate: row.due_date ? getIstDateString(row.due_date) : '',
        partyName: row.party_name || '',
        partyId: row.party_id || '',
        items: typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json,
        totalAmount: parseFloat(row.total_amount || 0),
        ...purchaseExtras(row),
        createdAt: row.created_at
      }
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to fetch purchase order.' });
  }
}

export async function createPurchaseOrderHandler(req: FastifyRequest, reply: FastifyReply) {
  const pool = getDbPool();
  const client = await pool.connect();

  try {
    const user = (req as any).user;
    const {
      id,
      businessId,
      date,
      dueDate,
      partyName,
      partyId,
      items,
      totalAmount
    } = req.body as any;

    let activeBusinessId = businessId || (req.headers['x-business-id'] as string);
    if (!activeBusinessId && user?.userId) {
      const bizRes = await client.query(
        'SELECT id FROM business_profile WHERE owner_id = $1 ORDER BY created_at ASC LIMIT 1',
        [user.userId]
      );
      if (bizRes.rows.length > 0) activeBusinessId = bizRes.rows[0].id;
    }

    if (!activeBusinessId) {
      client.release();
      return reply.status(400).send({ success: false, message: 'Active business ID required to create purchase order.' });
    }

    // Start ACID Transaction
    await client.query('BEGIN');

    const body = req.body as any || {};
    let nextOrderNo: number;
    if (body.orderNo && parseInt(body.orderNo, 10) > 0) {
      nextOrderNo = parseInt(body.orderNo, 10);
    } else if (body.order_no && parseInt(body.order_no, 10) > 0) {
      nextOrderNo = parseInt(body.order_no, 10);
    } else {
      const maxOrderRes = await client.query(
        `SELECT COALESCE(MAX(order_no), 2000) AS max_ord FROM purchase_orders WHERE business_id = $1`,
        [activeBusinessId]
      );
      nextOrderNo = parseInt(maxOrderRes.rows[0].max_ord, 10) + 1;
    }

    const parsedItems = Array.isArray(items) ? items : (typeof items === 'string' ? JSON.parse(items) : []);
    const parsedTotal = parseFloat(totalAmount || 0);
    const orderDate = getIstDateString(date);
    const orderDueDate = dueDate ? getIstDateString(dueDate) : null;

    const validId = id ? toDeterministicUuid(id) : null;
    const validPartyId = toValidUuidOrNull(partyId);

    // 2. Insert into purchase_orders
    const insertRes = await client.query(
      `INSERT INTO purchase_orders (
        id, business_id, order_no, date, due_date, party_name, party_id, items_json, total_amount
      ) VALUES (
        COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9
      ) RETURNING *`,
      [
        validId,
        activeBusinessId,
        nextOrderNo,
        orderDate,
        orderDueDate,
        partyName || 'Vendor',
        validPartyId,
        JSON.stringify(parsedItems),
        parsedTotal
      ]
    );

    const createdOrder = insertRes.rows[0];

    // Analytics, same transaction: first purchase per business.
    await recordAnalyticsEvent(client, { name: ANALYTICS_EVENTS.FIRST_PURCHASE_CREATED, businessId: activeBusinessId, recordId: createdOrder.id, userId: user?.userId ?? null, platform: getRequestPlatform(req), params: { value: moneyValue(createdOrder.total_amount), currency: 'INR' } });
    await recordAnalyticsEvent(client, { name: ANALYTICS_EVENTS.PURCHASE_CREATED, businessId: activeBusinessId, recordId: createdOrder.id, userId: user?.userId ?? null, platform: getRequestPlatform(req), params: { value: moneyValue(createdOrder.total_amount), currency: 'INR' } });
    {
      const extraErr = await savePurchaseExtras(client, createdOrder.id, activeBusinessId, req.body);
      if (extraErr) {
        await client.query('ROLLBACK');
        client.release();
        return reply.status(400).send({ success: false, message: extraErr });
      }
    }

    // 3. Atomically increment inventory stock for each line item
    for (const item of parsedItems) {
      const qty = parseInt(item.qty || 1, 10);
      const itemId = item.id;
      const itemName = item.itemName || item.name;
      const validItemId = toValidUuidOrNull(itemId);

      if (validItemId) {
        await client.query(
          `UPDATE items SET stock = stock + $1 WHERE id = $2 AND business_id = $3`,
          [qty, validItemId, activeBusinessId]
        );
      } else if (itemName) {
        await client.query(
          `UPDATE items SET stock = stock + $1 WHERE LOWER(name) = LOWER($2) AND business_id = $3`,
          [qty, itemName, activeBusinessId]
        );
      }
    }

    // 4. Ledger integrity: party opening_balance represents initial balance and is preserved without mutation.

    // 5. Activity log
    let logMemberId = null;
    let logMemberName = null;
    try {
      const cleanPhone = (user.phone || '').replace(/\D/g, '').slice(-10);
      const mRes = await client.query(
        `SELECT id, name FROM team_members 
         WHERE business_id = $1 AND (user_id = $2 OR (phone IS NOT NULL AND RIGHT(phone, 10) = $3))
         LIMIT 1`,
        [activeBusinessId, user.userId, cleanPhone]
      );
      if (mRes.rows.length > 0) {
        logMemberId = mRes.rows[0].id;
        logMemberName = mRes.rows[0].name;
      }
    } catch (_) {}

    const targetParty = partyName || 'Vendor';
    await client.query(
      `INSERT INTO activity_logs (business_id, user_id, user_name, module, action, details, member_id, member_name, activity_type, title, subtitle, amount)
       VALUES ($1, $2, $3, 'Purchases', 'CREATE', $4, $5, $6, 'itemPurchased', 'Item Purchased', $7, $8)`,
      [
        activeBusinessId,
        user.userId,
        user.phone || 'User',
        `Purchase Order #${nextOrderNo} created for total ₹${parsedTotal.toFixed(2)}`,
        logMemberId,
        logMemberName,
        `PO #${nextOrderNo} - ${targetParty}`,
        parsedTotal
      ]
    );

    await client.query('COMMIT');
    client.release();

    return reply.status(201).send({
      success: true,
      message: 'Purchase order created successfully',
      order: {
        id: createdOrder.id,
        businessId: createdOrder.business_id,
        orderNo: createdOrder.order_no,
        date: getIstDateString(createdOrder.date),
        totalAmount: parseFloat(createdOrder.total_amount),
        partyName: createdOrder.party_name,
        partyId: createdOrder.party_id,
        items: parsedItems,
        createdAt: createdOrder.created_at
      }
    });
  } catch (error: any) {
    await client.query('ROLLBACK');
    client.release();
    console.error('Create Purchase Order Error:', error);
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to create purchase order.' });
  }
}

export async function updatePurchaseOrderHandler(req: FastifyRequest, reply: FastifyReply) {
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    const { id } = req.params as { id: string };
    const body = (req.body as any) || {};
    const businessId = bizIdOf(req);
    if (!businessId) {
      return reply.status(400).send({ success: false, message: 'Active business ID required to update purchase order.' });
    }
    const orderId = toDeterministicUuid(id);

    const total = body.totalAmount === undefined || body.totalAmount === null || body.totalAmount === '' ? undefined : Number(body.totalAmount);
    if (total !== undefined && (!Number.isFinite(total) || total < 0)) {
      return reply.status(400).send({ success: false, message: 'Total amount must be a valid number (0 or more).' });
    }
    let newItems: any[] | undefined;
    if (body.items !== undefined) {
      newItems = parseItems(body.items);
      if (newItems.length === 0) {
        return reply.status(400).send({ success: false, message: 'A purchase must contain at least one item.' });
      }
    }

    await client.query('BEGIN');

    const existingRes = await client.query('SELECT * FROM purchase_orders WHERE id = $1 AND business_id = $2 FOR UPDATE', [orderId, businessId]);
    if (existingRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return reply.status(404).send({ success: false, message: 'Purchase order not found.' });
    }
    const existing = existingRes.rows[0];

    let orderNo = existing.order_no;
    const wantedNo = body.orderNo !== undefined ? parseInt(body.orderNo, 10) : NaN;
    if (Number.isFinite(wantedNo) && wantedNo > 0 && wantedNo !== existing.order_no) {
      const dup = await client.query('SELECT 1 FROM purchase_orders WHERE business_id = $1 AND order_no = $2 AND id <> $3 LIMIT 1', [businessId, wantedNo, orderId]);
      if (dup.rows.length > 0) {
        await client.query('ROLLBACK');
        return reply.status(409).send({ success: false, message: `Purchase number ${wantedNo} already exists.` });
      }
      orderNo = wantedNo;
    }

    let partyId = existing.party_id;
    if (body.partyId !== undefined) {
      const wantedParty = body.partyId ? toValidUuidOrNull(body.partyId) : null;
      if (body.partyId && wantedParty) {
        const pr = await client.query('SELECT 1 FROM parties WHERE id = $1 AND business_id = $2', [wantedParty, businessId]);
        if (pr.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.status(400).send({ success: false, message: 'Selected supplier was not found.' });
        }
      }
      partyId = wantedParty;
    }

    // Net stock change (purchase adds stock). No clamping: reversal + re-apply used to inflate stock.
    const oldItems = parseItems(existing.items_json);
    const finalItems = newItems !== undefined ? newItems : oldItems;
    if (newItems !== undefined) {
      const itemCols = await tableCols(client, 'items');
      await applyStockDelta(client, businessId, oldItems, newItems, 'in', itemCols);
    }

    const poCols = await tableCols(client, 'purchase_orders');
    const upd = await client.query(
      `UPDATE purchase_orders SET
         order_no = $1, date = $2, due_date = $3, party_name = $4, party_id = $5, items_json = $6, total_amount = $7
         ${poCols.has('updated_at') ? ', updated_at = CURRENT_TIMESTAMP' : ''}
       WHERE id = $8 AND business_id = $9
       RETURNING *`,
      [
        orderNo,
        body.date ? getIstDateString(body.date) : existing.date,
        body.dueDate === undefined ? existing.due_date : body.dueDate ? getIstDateString(body.dueDate) : null,
        body.partyName === undefined || body.partyName === null || String(body.partyName).trim() === '' ? existing.party_name : String(body.partyName).trim(),
        partyId,
        JSON.stringify(finalItems),
        total !== undefined ? total : existing.total_amount,
        orderId,
        businessId
      ]
    );

    const extraErr = await savePurchaseExtras(client, orderId, businessId, body);
    if (extraErr) {
      await client.query('ROLLBACK');
      return reply.status(400).send({ success: false, message: extraErr });
    }
    const fresh = (await client.query('SELECT * FROM purchase_orders WHERE id = $1', [orderId])).rows[0] || upd.rows[0];

    await auditLog(client, req, businessId, {
      module: 'Purchases', action: 'UPDATE', activityType: 'purchaseUpdated', title: 'Purchase Updated', amount: parseFloat(fresh.total_amount || 0),
      details: `Updated purchase #${fresh.order_no}`, subtitle: `Purchase #${fresh.order_no} - ${fresh.party_name || 'Vendor'}`
    });

    await client.query('COMMIT');

    return reply.send({
      success: true,
      message: 'Purchase updated successfully.',
      order: {
        id: fresh.id,
        businessId: fresh.business_id,
        orderNo: fresh.order_no,
        date: getIstDateString(fresh.date),
        dueDate: fresh.due_date ? getIstDateString(fresh.due_date) : '',
        partyName: fresh.party_name || '',
        partyId: fresh.party_id || '',
        items: parseItems(fresh.items_json),
        totalAmount: parseFloat(fresh.total_amount || 0),
        ...purchaseExtras(fresh),
        createdAt: fresh.created_at
      }
    });
  } catch (error: any) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Update Purchase Order Error:', error);
    if (error?.code === '23505') {
      return reply.status(409).send({ success: false, message: 'That purchase number already exists.' });
    }
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to update purchase order.' });
  } finally {
    client.release();
  }
}

export async function deletePurchaseOrderHandler(req: FastifyRequest, reply: FastifyReply) {
  const pool = getDbPool();
  const client = await pool.connect();

  try {
    const access = (req as any).businessAccess;
    const activeBusinessId = access?.businessId || (req.headers['x-business-id'] as string);
    const { id } = req.params as { id: string };
    const targetId = toDeterministicUuid(id);

    if (!activeBusinessId) {
      client.release();
      return reply.status(400).send({ success: false, message: 'Business ID is required.' });
    }

    await client.query('BEGIN');
    const existingRes = await client.query(
      `SELECT items_json FROM purchase_orders WHERE id = $1 AND business_id = $2 LIMIT 1`,
      [targetId, activeBusinessId]
    );

    if (existingRes.rows.length > 0) {
      const rawItems = existingRes.rows[0].items_json;
      const items: any[] = typeof rawItems === 'string' ? JSON.parse(rawItems) : (rawItems || []);
      for (const item of items) {
        const qty = parseInt(item.qty || item.quantity || 0, 10);
        if (qty <= 0) continue;
        if (item.itemId) {
          await client.query(
            `UPDATE items SET stock = GREATEST(0, stock - $1), updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND business_id = $3`,
            [qty, toDeterministicUuid(item.itemId), activeBusinessId]
          );
        } else if (item.name || item.itemName) {
          await client.query(
            `UPDATE items SET stock = GREATEST(0, stock - $1), updated_at = CURRENT_TIMESTAMP WHERE LOWER(TRIM(name)) = LOWER(TRIM($2)) AND business_id = $3`,
            [qty, String(item.name || item.itemName), activeBusinessId]
          );
        }
      }
      await client.query(
        `DELETE FROM purchase_orders WHERE id = $1 AND business_id = $2`,
        [targetId, activeBusinessId]
      );
      await client.query(
        `DELETE FROM payments WHERE id = $1 AND business_id = $2`,
        [toDeterministicUuid(`${id}_pay`), activeBusinessId]
      );
    }

    await client.query('COMMIT');
    client.release();
    return reply.send({ success: true, message: 'Purchase order deleted successfully' });
  } catch (error: any) {
    await client.query('ROLLBACK');
    client.release();
    console.error('Delete Purchase Order Error:', error);
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to delete purchase order.' });
  }
}
