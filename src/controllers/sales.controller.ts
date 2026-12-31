import { FastifyRequest, FastifyReply } from 'fastify';
import { getDbPool } from '../db/connection.js';
import { ANALYTICS_EVENTS, getRequestPlatform, gstFlag, moneyValue, recordAnalyticsEvent } from '../services/analytics.service.js';
import { getIstDateString, toDeterministicUuid, toValidUuidOrNull } from '../utils/common.utils.js';
import { applyStockDelta, auditLog, bizIdOf, parseItems, tableCols } from '../utils/edit.utils.js';

export async function getSalesOrdersHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { businessId, partyId, startDate, endDate } = req.query as {
      businessId?: string;
      partyId?: string;
      startDate?: string;
      endDate?: string;
    };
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

    let query = `SELECT * FROM sales_orders WHERE business_id = $1`;
    const params: any[] = [activeBusinessId];

    if (partyId) {
      params.push(partyId);
      query += ` AND party_id = $${params.length}`;
    }

    if (startDate) {
      params.push(startDate);
      query += ` AND date >= $${params.length}`;
    }

    if (endDate) {
      params.push(endDate);
      query += ` AND date <= $${params.length}`;
    }

    query += ` ORDER BY invoice_no DESC, created_at DESC LIMIT 200`;

    const res = await pool.query(query, params);

    return reply.send({
      success: true,
      orders: res.rows.map((row: any) => ({
        id: row.id,
        businessId: row.business_id,
        invoiceNo: row.invoice_no,
        date: getIstDateString(row.date),
        paymentMode: row.payment_mode || 'Cash',
        isOneTimeCustomer: row.is_one_time_customer === 1,
        partyId: row.party_id || '',
        customerName: row.customer_name || '',
        customerPhone: row.customer_phone || '',
        items: typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json,
        totalAmount: parseFloat(row.total_amount || 0),
        receivedAmount: parseFloat(row.received_amount || 0),
        paymentType: row.payment_type || 'Cash',
        stateOfSupply: row.state_of_supply || '',
        description: row.description || '',
        termsAndConditions: row.terms_and_conditions || '',
        createdAt: row.created_at
      }))
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to fetch sales orders.' });
  }
}

export async function getSaleOrderByIdHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    const pool = getDbPool();

    const scopeBiz = bizIdOf(req);
    const res = scopeBiz
      ? await pool.query('SELECT * FROM sales_orders WHERE id = $1 AND business_id = $2 LIMIT 1', [id, scopeBiz])
      : await pool.query('SELECT * FROM sales_orders WHERE id = $1 LIMIT 1', [id]);
    if (res.rows.length === 0) {
      return reply.status(404).send({ success: false, message: 'Sale order not found.' });
    }

    const row = res.rows[0];
    return reply.send({
      success: true,
      order: {
        id: row.id,
        businessId: row.business_id,
        invoiceNo: row.invoice_no,
        date: getIstDateString(row.date),
        paymentMode: row.payment_mode || 'Cash',
        isOneTimeCustomer: row.is_one_time_customer === 1,
        partyId: row.party_id || '',
        customerName: row.customer_name || '',
        customerPhone: row.customer_phone || '',
        items: typeof row.items_json === 'string' ? JSON.parse(row.items_json) : row.items_json,
        totalAmount: parseFloat(row.total_amount || 0),
        receivedAmount: parseFloat(row.received_amount || 0),
        paymentType: row.payment_type || 'Cash',
        stateOfSupply: row.state_of_supply || '',
        description: row.description || '',
        termsAndConditions: row.terms_and_conditions || '',
        createdAt: row.created_at
      }
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to fetch sale order.' });
  }
}

export async function createSaleOrderHandler(req: FastifyRequest, reply: FastifyReply) {
  const pool = getDbPool();
  const client = await pool.connect();

  try {
    const user = (req as any).user;
    const {
      id,
      businessId,
      date,
      paymentMode,
      isOneTimeCustomer,
      partyId,
      customerName,
      customerPhone,
      items,
      totalAmount,
      receivedAmount,
      paymentType,
      stateOfSupply,
      description,
      termsAndConditions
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
      return reply.status(400).send({ success: false, message: 'Active business ID required to create sales invoice.' });
    }

    // Start ACID Transaction
    await client.query('BEGIN');

    const body = req.body as any || {};
    let nextInvoiceNo: number;
    if (body.invoiceNo && parseInt(body.invoiceNo, 10) > 0) {
      nextInvoiceNo = parseInt(body.invoiceNo, 10);
    } else if (body.invoice_no && parseInt(body.invoice_no, 10) > 0) {
      nextInvoiceNo = parseInt(body.invoice_no, 10);
    } else {
      const maxInvRes = await client.query(
        `SELECT COALESCE(MAX(invoice_no), 1000) AS max_inv FROM sales_orders WHERE business_id = $1`,
        [activeBusinessId]
      );
      nextInvoiceNo = parseInt(maxInvRes.rows[0].max_inv, 10) + 1;
    }

    const parsedItems = Array.isArray(items) ? items : (typeof items === 'string' ? JSON.parse(items) : []);
    const parsedTotal = parseFloat(totalAmount || 0);
    const parsedReceived = parseFloat(receivedAmount || 0);
    const saleDate = getIstDateString(date);

    const validId = id ? toDeterministicUuid(id) : null;
    const validPartyId = toValidUuidOrNull(partyId);

    let finalCustomerName = (customerName && customerName.trim().length > 0) ? customerName.trim() : 'Customer';
    let finalCustomerPhone = (customerPhone && customerPhone.trim().length > 0) ? customerPhone.trim() : '';

    if ((!finalCustomerPhone || finalCustomerName === 'Customer') && validPartyId) {
      const partyRes = await client.query('SELECT name, contact_number FROM parties WHERE id = $1 LIMIT 1', [validPartyId]);
      if (partyRes.rows.length > 0) {
        if (!finalCustomerPhone && partyRes.rows[0].contact_number) {
          finalCustomerPhone = partyRes.rows[0].contact_number;
        }
        if (finalCustomerName === 'Customer' && partyRes.rows[0].name) {
          finalCustomerName = partyRes.rows[0].name;
        }
      }
    }

    // 2. Insert into sales_orders
    const insertRes = await client.query(
      `INSERT INTO sales_orders (
        id, business_id, invoice_no, date, payment_mode, is_one_time_customer,
        party_id, customer_name, customer_phone, items_json, total_amount,
        received_amount, payment_type, state_of_supply, description, terms_and_conditions
      ) VALUES (
        COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16
      ) RETURNING *`,
      [
        validId,
        activeBusinessId,
        nextInvoiceNo,
        saleDate,
        paymentMode || 'Cash',
        isOneTimeCustomer ? 1 : 0,
        validPartyId,
        finalCustomerName,
        finalCustomerPhone,
        JSON.stringify(parsedItems),
        parsedTotal,
        parsedReceived,
        paymentType || 'Cash',
        stateOfSupply || '',
        description || '',
        termsAndConditions || ''
      ]
    );

    const createdOrder = insertRes.rows[0];

    // Analytics, same transaction (a failure here never fails the sale).
    const saleAnalytics = { businessId: activeBusinessId, recordId: createdOrder.id, userId: user?.userId ?? null, platform: getRequestPlatform(req) };
    await recordAnalyticsEvent(client, { ...saleAnalytics, name: ANALYTICS_EVENTS.INVOICE_CREATED, params: { value: moneyValue(createdOrder.total_amount), currency: 'INR', gst: gstFlag(parsedItems) } });
    await recordAnalyticsEvent(client, { ...saleAnalytics, name: ANALYTICS_EVENTS.FIRST_INVOICE_CREATED, params: { value: moneyValue(createdOrder.total_amount), currency: 'INR' } });

    // 3. Atomically deduct inventory stock for each line item
    for (const item of parsedItems) {
      const qty = parseInt(item.qty || 1, 10);
      const itemId = item.id;
      const itemName = item.itemName || item.name;
      const validItemId = toValidUuidOrNull(itemId);

      if (validItemId) {
        await client.query(
          `UPDATE items SET stock = stock - $1 WHERE id = $2 AND business_id = $3`,
          [qty, validItemId, activeBusinessId]
        );
      } else if (itemName) {
        await client.query(
          `UPDATE items SET stock = stock - $1 WHERE LOWER(name) = LOWER($2) AND business_id = $3`,
          [qty, itemName, activeBusinessId]
        );
      }
    }

    // 4. Ledger integrity: party opening_balance represents initial balance and is preserved without mutation.
    // Dynamic net balance is computed from opening_balance + sales - purchases - payments.

    // 5. Audit Log Entry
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

    const targetCustomer = isOneTimeCustomer ? 'One-time Customer' : (customerName || 'Customer');
    await client.query(
      `INSERT INTO activity_logs (business_id, user_id, user_name, module, action, details, member_id, member_name, activity_type, title, subtitle, amount)
       VALUES ($1, $2, $3, 'Sales', 'CREATE', $4, $5, $6, 'itemSold', 'Item Sold', $7, $8)`,
      [
        activeBusinessId,
        user.userId,
        user.phone || 'User',
        `Invoice #${nextInvoiceNo} created for total ₹${parsedTotal.toFixed(2)}`,
        logMemberId,
        logMemberName,
        `Invoice #${nextInvoiceNo} - ${targetCustomer}`,
        parsedTotal
      ]
    );

    await client.query('COMMIT');
    client.release();

    return reply.status(201).send({
      success: true,
      message: 'Sales invoice created successfully',
      order: {
        id: createdOrder.id,
        businessId: createdOrder.business_id,
        invoiceNo: createdOrder.invoice_no,
        date: getIstDateString(createdOrder.date),
        totalAmount: parseFloat(createdOrder.total_amount),
        receivedAmount: parseFloat(createdOrder.received_amount),
        customerName: createdOrder.customer_name,
        customerPhone: createdOrder.customer_phone,
        items: parsedItems,
        createdAt: createdOrder.created_at
      }
    });
  } catch (error: any) {
    await client.query('ROLLBACK');
    client.release();
    console.error('Create Sale Order Error:', error);
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to create sales invoice.' });
  }
}

export async function updateSaleOrderHandler(req: FastifyRequest, reply: FastifyReply) {
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    const { id } = req.params as { id: string };
    const body = (req.body as any) || {};
    const businessId = bizIdOf(req);
    if (!businessId) {
      return reply.status(400).send({ success: false, message: 'Active business ID required to update sale order.' });
    }
    const orderId = toDeterministicUuid(id);

    // ---- validation (before touching the database) ----
    const num = (v: any) => (v === undefined || v === null || v === '' ? undefined : Number(v));
    const total = num(body.totalAmount);
    const received = num(body.receivedAmount);
    for (const [label, v] of [['Total amount', total], ['Received amount', received]] as const) {
      if (v !== undefined && (!Number.isFinite(v) || v < 0)) {
        return reply.status(400).send({ success: false, message: `${label} must be a valid number (0 or more).` });
      }
    }
    let newItems: any[] | undefined;
    if (body.items !== undefined) {
      newItems = parseItems(body.items);
      if (newItems.length === 0) {
        return reply.status(400).send({ success: false, message: 'A sale must contain at least one item.' });
      }
    }

    await client.query('BEGIN');

    // Lock the row so two concurrent edits cannot both reverse the same old stock.
    const existingRes = await client.query('SELECT * FROM sales_orders WHERE id = $1 AND business_id = $2 FOR UPDATE', [orderId, businessId]);
    if (existingRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return reply.status(404).send({ success: false, message: 'Sale order not found.' });
    }
    const existing = existingRes.rows[0];

    // Invoice number: keep unless explicitly changed; never collide with another sale.
    let invoiceNo = existing.invoice_no;
    if (body.invoiceNo !== undefined && body.invoiceNo !== null && String(body.invoiceNo).trim() !== '') {
      const wanted = String(body.invoiceNo).trim();
      if (wanted !== String(existing.invoice_no)) {
        const dup = await client.query('SELECT 1 FROM sales_orders WHERE business_id = $1 AND invoice_no::text = $2 AND id <> $3 LIMIT 1', [businessId, wanted, orderId]);
        if (dup.rows.length > 0) {
          await client.query('ROLLBACK');
          return reply.status(409).send({ success: false, message: `Invoice number ${wanted} already exists.` });
        }
        invoiceNo = /^\d+$/.test(wanted) ? parseInt(wanted, 10) : wanted;
      }
    }

    // Party must belong to this business.
    let partyId = existing.party_id;
    if (body.partyId !== undefined) {
      const wantedParty = body.partyId ? toValidUuidOrNull(body.partyId) : null;
      if (body.partyId && wantedParty) {
        const pr = await client.query('SELECT 1 FROM parties WHERE id = $1 AND business_id = $2', [wantedParty, businessId]);
        if (pr.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.status(400).send({ success: false, message: 'Selected party was not found.' });
        }
      }
      partyId = wantedParty;
    }

    // ---- stock: apply the NET change between old and new lines ----
    const oldItems = parseItems(existing.items_json);
    const finalItems = newItems !== undefined ? newItems : oldItems;
    if (newItems !== undefined) {
      const itemCols = await tableCols(client, 'items');
      await applyStockDelta(client, businessId, oldItems, newItems, 'out', itemCols);
    }

    const pick = <T>(v: T | undefined | null, fallback: T) => (v === undefined || v === null ? fallback : v);
    const isOneTime = body.isOneTimeCustomer === undefined ? existing.is_one_time_customer : body.isOneTimeCustomer ? 1 : 0;

    const upd = await client.query(
      `UPDATE sales_orders SET
         invoice_no = $1, date = $2, payment_mode = $3, is_one_time_customer = $4, party_id = $5,
         customer_name = $6, customer_phone = $7, items_json = $8, total_amount = $9, received_amount = $10,
         payment_type = $11, state_of_supply = $12, description = $13, terms_and_conditions = $14,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = $15 AND business_id = $16
       RETURNING *`,
      [
        invoiceNo,
        body.date ? getIstDateString(body.date) : existing.date,
        pick(body.paymentMode, existing.payment_mode),
        isOneTime,
        partyId,
        pick(body.customerName, existing.customer_name),
        pick(body.customerPhone, existing.customer_phone),
        JSON.stringify(finalItems),
        total !== undefined ? total : existing.total_amount,
        received !== undefined ? received : existing.received_amount,
        pick(body.paymentType, existing.payment_type),
        pick(body.stateOfSupply, existing.state_of_supply),
        pick(body.description, existing.description),
        pick(body.termsAndConditions, existing.terms_and_conditions),
        orderId,
        businessId
      ]
    );
    const row = upd.rows[0];

    await auditLog(client, req, businessId, {
      module: 'Sales', action: 'UPDATE', activityType: 'saleUpdated', title: 'Sale Updated', amount: parseFloat(row.total_amount || 0),
      details: `Updated sale #${row.invoice_no}`, subtitle: `Invoice #${row.invoice_no} - ${row.customer_name || 'Customer'}`
    });

    await client.query('COMMIT');

    return reply.send({
      success: true,
      message: 'Sale updated successfully.',
      order: {
        id: row.id,
        businessId: row.business_id,
        invoiceNo: row.invoice_no,
        date: getIstDateString(row.date),
        paymentMode: row.payment_mode || 'Cash',
        isOneTimeCustomer: row.is_one_time_customer === 1,
        partyId: row.party_id || '',
        customerName: row.customer_name || '',
        customerPhone: row.customer_phone || '',
        items: parseItems(row.items_json),
        totalAmount: parseFloat(row.total_amount || 0),
        receivedAmount: parseFloat(row.received_amount || 0),
        paymentType: row.payment_type || 'Cash',
        stateOfSupply: row.state_of_supply || '',
        description: row.description || '',
        termsAndConditions: row.terms_and_conditions || '',
        createdAt: row.created_at
      }
    });
  } catch (error: any) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Update Sale Order Error:', error);
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to update sale order.' });
  } finally {
    client.release();
  }
}

export async function deleteSaleOrderHandler(req: FastifyRequest, reply: FastifyReply) {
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
      `SELECT items_json FROM sales_orders WHERE id = $1 AND business_id = $2 LIMIT 1`,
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
            `UPDATE items SET stock = stock + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND business_id = $3`,
            [qty, toDeterministicUuid(item.itemId), activeBusinessId]
          );
        } else if (item.name || item.itemName) {
          await client.query(
            `UPDATE items SET stock = stock + $1, updated_at = CURRENT_TIMESTAMP WHERE LOWER(TRIM(name)) = LOWER(TRIM($2)) AND business_id = $3`,
            [qty, String(item.name || item.itemName), activeBusinessId]
          );
        }
      }
      await client.query(
        `DELETE FROM sales_orders WHERE id = $1 AND business_id = $2`,
        [targetId, activeBusinessId]
      );
    }

    await client.query('COMMIT');
    client.release();
    return reply.send({ success: true, message: 'Sales invoice deleted successfully' });
  } catch (error: any) {
    await client.query('ROLLBACK');
    client.release();
    console.error('Delete Sale Order Error:', error);
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to delete sales invoice.' });
  }
}
