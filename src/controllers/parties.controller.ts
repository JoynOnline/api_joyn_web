import { FastifyRequest, FastifyReply } from 'fastify';
import { getDbPool } from '../db/connection.js';
import { ANALYTICS_EVENTS, clipParam, getRequestPlatform, withAnalyticsTransaction } from '../services/analytics.service.js';
import { toDeterministicUuid } from '../utils/common.utils.js';
import { bizIdOf, buildUpdate, tableCols, touchSets, FieldSpec } from '../utils/edit.utils.js';

export async function getPartiesHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { businessId, partyType } = req.query as { businessId?: string; partyType?: string };
    const pool = getDbPool();
    const user = (req as any).user;

    let activeBiz = businessId || (req.headers['x-business-id'] as string);
    if (!activeBiz && user?.userId) {
      const bizRes = await pool.query(
        'SELECT id FROM business_profile WHERE owner_id = $1 ORDER BY created_at ASC LIMIT 1',
        [user.userId]
      );
      if (bizRes.rows.length > 0) activeBiz = bizRes.rows[0].id;
    }

    let query = `
      SELECT DISTINCT ON (LOWER(TRIM(name))) *
      FROM parties
      WHERE 1=1
    `;
    const params: any[] = [];

    if (activeBiz) {
      params.push(activeBiz);
      query += ` AND business_id = $${params.length}`;
    }
    if (partyType && partyType.toLowerCase() !== 'all') {
      const pLower = partyType.toLowerCase().trim();
      if (pLower === 'customer' || pLower === 'customers') {
        query += ` AND (LOWER(party_type) = 'customer' OR LOWER(party_type) = 'both')`;
      } else if (pLower === 'supplier' || pLower === 'suppliers') {
        query += ` AND (LOWER(party_type) = 'supplier' OR LOWER(party_type) = 'both')`;
      } else {
        params.push(pLower);
        query += ` AND LOWER(party_type) = $${params.length}`;
      }
    }
    query += ` ORDER BY LOWER(TRIM(name)), created_at ASC`;

    const res = await pool.query(query, params);

        const purchaseColumns = await tableCols(pool, 'purchase_orders');

    if (!purchaseColumns.has('paid_amount')) {
      throw new Error('purchase_orders.paid_amount column is missing.');
    }

    const purchaseDueRes = await pool.query(
      `SELECT party_id, SUM(total_amount - COALESCE(paid_amount, 0)) AS amount
       FROM purchase_orders
       WHERE business_id = $1 AND party_id IS NOT NULL
       GROUP BY party_id`,
      [activeBiz]
    );

    const paymentOutRes = await pool.query(
      `SELECT party_id, SUM(received_amount) AS amount
       FROM payments
       WHERE business_id = $1 AND party_id IS NOT NULL AND is_payment_out = 1
       GROUP BY party_id`,
      [activeBiz]
    );

    const purchaseDueByParty = new Map<string, number>();
    for (const row of purchaseDueRes.rows) {
      purchaseDueByParty.set(String(row.party_id), Number(row.amount || 0));
    }

    const paymentOutByParty = new Map<string, number>();
    for (const row of paymentOutRes.rows) {
      paymentOutByParty.set(String(row.party_id), Number(row.amount || 0));
    }

    const currentBalanceFor = (p: any): number | null => {
      const partyType = String(p.party_type || '').toLowerCase();

      if (partyType !== 'supplier' && partyType !== 'vendor') {
        return null;
      }

      const opening = Math.abs(Number(p.opening_balance) || 0);
      const balanceType = String(p.balance_type || '').toLowerCase();
      const openingSigned = balanceType === 'topay' ? -opening : opening;

      const purchaseDue = purchaseDueByParty.get(String(p.id)) || 0;
      const paymentOut = paymentOutByParty.get(String(p.id)) || 0;

      return openingSigned - purchaseDue + paymentOut;
    };

    const mapped = res.rows.map((p: any) => ({
      id: p.id,
      businessId: p.business_id,
      name: p.name,
      category: p.category || 'General',
      contactNumber: p.contact_number || '',
      email: p.email || '',
      address: p.address || '',
      city: p.city || '',
      openingBalance: parseFloat(p.opening_balance || 0),
      currentBalance: currentBalanceFor(p),
      balanceType: p.balance_type || 'toReceive',
      creditLimit: p.credit_limit ? parseFloat(p.credit_limit) : null,
      partyType: p.party_type || 'customer',
      priorityLevel: p.priority_level || 'medium',
      avatarIndex: p.avatar_index || 0,
      photoPath: p.photo_url || '',
      gstNumber: p.gst_number || '',
      partyNumber: p.party_number,
      partyCode: p.party_code || (p.party_number ? `PRT-${p.party_number}` : null),
      createdAt: p.created_at
    }));

    return reply.send({
      success: true,
      parties: mapped,
      data: mapped
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to fetch parties.' });
  }
}

export async function createPartyHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const {
      businessId,
      name,
      category,
      contactNumber,
      phone,
      email,
      address,
      city,
      openingBalance,
      balanceType,
      creditLimit,
      partyType,
      priorityLevel,
      avatarIndex
    } = req.body as any;

    const pool = getDbPool();
    const user = (req as any).user;
    let activeBiz = businessId || (req.headers['x-business-id'] as string);
    if (!activeBiz && user?.userId) {
      const bizRes = await pool.query(
        'SELECT id FROM business_profile WHERE owner_id = $1 ORDER BY created_at ASC LIMIT 1',
        [user.userId]
      );
      if (bizRes.rows.length > 0) activeBiz = bizRes.rows[0].id;
    }

    if (!name || !activeBiz) {
      return reply.status(400).send({ success: false, message: 'Party name and businessId are required.' });
    }

    const body = req.body as any || {};
    const effectiveType = (partyType || body.type || 'customer').toString().toLowerCase();

    const explicitId = body.id ? toDeterministicUuid(body.id) : null;

    // Check if a party with the same id OR same name already exists for this business
    let existingQuery = 'SELECT * FROM parties WHERE business_id = $1 AND (LOWER(TRIM(name)) = LOWER(TRIM($2))';
    const checkParams: any[] = [activeBiz, name.trim()];
    if (explicitId) {
      existingQuery += ' OR id = $3';
      checkParams.push(explicitId);
    }
    existingQuery += ') ORDER BY created_at ASC LIMIT 1';

    const existingRes = await pool.query(existingQuery, checkParams);
    let p: any;

    if (existingRes.rows.length > 0) {
      // Party already exists: UPDATE instead of creating a duplicate row!
      const targetId = existingRes.rows[0].id;
      const updateRes = await pool.query(
        `UPDATE parties SET
          name = $1,
          category = COALESCE($2, category),
          contact_number = CASE WHEN $3 <> '' THEN $3 ELSE contact_number END,
          email = CASE WHEN $4 <> '' THEN $4 ELSE email END,
          address = CASE WHEN $5 <> '' THEN $5 ELSE address END,
          city = CASE WHEN $6 <> '' THEN $6 ELSE city END,
          opening_balance = COALESCE($7, opening_balance),
          balance_type = COALESCE($8, balance_type),
          credit_limit = COALESCE($9, credit_limit),
          party_type = COALESCE($10, party_type),
          priority_level = COALESCE($11, priority_level),
          avatar_index = COALESCE($12, avatar_index),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $13 AND business_id = $14
        RETURNING *`,
        [
          name.trim(),
          category || null,
          contactNumber || phone || '',
          email || '',
          address || '',
          city || '',
          openingBalance !== undefined ? openingBalance : null,
          balanceType || null,
          creditLimit !== undefined ? creditLimit : null,
          effectiveType || null,
          priorityLevel || null,
          avatarIndex !== undefined ? avatarIndex : null,
          targetId,
          activeBiz
        ]
      );
      p = updateRes.rows[0];
    } else {
      const numRes = await pool.query(
        `SELECT COALESCE(MAX(party_number), 1000) + 1 AS next_num FROM parties WHERE business_id = $1`,
        [activeBiz]
      );
      const assignedNum = parseInt(body.partyNumber || body.party_number || numRes.rows[0].next_num, 10);
      const assignedCode = body.partyCode || body.party_code || `PRT-${assignedNum}`;

      const res = await withAnalyticsTransaction(pool, (client) => client.query(
        `INSERT INTO parties (
          id, business_id, name, category, contact_number, email, address, city,
          opening_balance, balance_type, credit_limit, party_type, priority_level, avatar_index,
          party_number, party_code
        ) VALUES (COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
        RETURNING *`,
        [
          explicitId,
          activeBiz,
          name.trim(),
          category || 'General',
          contactNumber || phone || '',
          email || '',
          address || '',
          city || '',
          openingBalance || 0,
          balanceType || 'toReceive',
          creditLimit || null,
          effectiveType,
          priorityLevel || 'medium',
          avatarIndex || 0,
          assignedNum,
          assignedCode
        ]
      ),
      (result) => [
        {
          name: ANALYTICS_EVENTS.FIRST_PARTY_ADDED,
          businessId: activeBiz,
          recordId: result.rows[0].id,
          userId: (req as any).user?.userId ?? null,
          platform: getRequestPlatform(req),
          params: { party_type: clipParam(effectiveType) },
        },
        {
          name: ANALYTICS_EVENTS.PARTY_ADDED,
          businessId: activeBiz,
          recordId: result.rows[0].id,
          userId: (req as any).user?.userId ?? null,
          platform: getRequestPlatform(req),
          params: { party_type: clipParam(effectiveType) },
        },
      ]);
      p = res.rows[0];
    }
    const returnParty = {
      id: p.id,
      businessId: p.business_id,
      name: p.name,
      contactNumber: p.contact_number,
      openingBalance: parseFloat(p.opening_balance || 0),
      balanceType: p.balance_type,
      partyType: p.party_type,
      partyNumber: p.party_number,
      partyCode: p.party_code,
      createdAt: p.created_at
    };

    return reply.status(201).send({
      success: true,
      message: 'Party created successfully',
      party: returnParty,
      data: returnParty
    });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to create party.' });
  }
}

const PARTY_SPECS: FieldSpec[] = [
  { col: 'name', keys: ['name'], label: 'Party name', kind: 'text', max: 150, required: true },
  { col: 'contact_number', keys: ['contactNumber', 'contact_number', 'phone'], label: 'Contact number', kind: 'text', max: 15, allowEmpty: true },
  { col: 'email', keys: ['email'], label: 'Email', kind: 'text', max: 150, allowEmpty: true },
  { col: 'address', keys: ['address', 'billing_address', 'billingAddress'], label: 'Address', kind: 'text', allowEmpty: true },
  { col: 'city', keys: ['city'], label: 'City', kind: 'text', max: 50, allowEmpty: true },
  { col: 'category', keys: ['category'], label: 'Category', kind: 'text', max: 50 },
  { col: 'opening_balance', keys: ['openingBalance', 'opening_balance'], label: 'Opening balance', kind: 'num' },
  { col: 'balance_type', keys: ['balanceType', 'balance_type'], label: 'Balance type', kind: 'text', max: 20 },
  { col: 'credit_limit', keys: ['creditLimit', 'credit_limit'], label: 'Credit limit', kind: 'num', min: 0, nullClears: true },
  { col: 'party_type', keys: ['partyType', 'party_type'], label: 'Party type', kind: 'text', max: 20 },
  { col: 'priority_level', keys: ['priorityLevel', 'priority_level'], label: 'Priority', kind: 'text', max: 20 },
  { col: 'avatar_index', keys: ['avatarIndex', 'avatar_index'], label: 'Avatar', kind: 'int', min: 0 },
  { col: 'photo_url', keys: ['photoPath', 'photoUrl', 'photo_url'], label: 'Photo', kind: 'text', trim: false, allowEmpty: true },
  { col: 'gst_number', keys: ['gstNumber', 'gst_number'], label: 'GSTIN', kind: 'text', max: 25, allowEmpty: true, upper: true }
];

export async function updatePartyHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    const targetId = toDeterministicUuid(id);
    const body = (req.body as any) || {};
    const businessId = bizIdOf(req);
    if (!businessId) {
      return reply.status(400).send({ success: false, message: 'Business ID is required.' });
    }
    const pool = getDbPool();
    const cols = await tableCols(pool, 'parties');

    const built = buildUpdate(cols, PARTY_SPECS, body);
    if (built.error) {
      return reply.status(400).send({ success: false, message: built.error });
    }
    const sets = [...built.sets, ...touchSets(cols)];
    if (sets.length === 0) {
      return reply.status(400).send({ success: false, message: 'No editable fields were provided.' });
    }
    const n = built.values.length;
    const res = await pool.query(
      `UPDATE parties SET ${sets.join(', ')} WHERE id = $${n + 1} AND business_id = $${n + 2} RETURNING *`,
      [...built.values, targetId, businessId]
    );

    if (res.rows.length === 0) {
      return reply.status(404).send({ success: false, message: 'Party not found' });
    }

    const p = res.rows[0];
    const party = {
      ...p, // raw columns kept for existing clients
      id: p.id,
      businessId: p.business_id,
      name: p.name,
      category: p.category || 'General',
      contactNumber: p.contact_number || '',
      email: p.email || '',
      address: p.address || '',
      city: p.city || '',
      openingBalance: parseFloat(p.opening_balance || 0),
      balanceType: p.balance_type || 'toReceive',
      creditLimit: p.credit_limit ? parseFloat(p.credit_limit) : null,
      partyType: p.party_type || 'customer',
      priorityLevel: p.priority_level || 'medium',
      avatarIndex: p.avatar_index || 0,
      photoPath: p.photo_url || '',
      gstNumber: p.gst_number || '',
      partyNumber: p.party_number,
      partyCode: p.party_code || (p.party_number ? `PRT-${p.party_number}` : null),
      createdAt: p.created_at
    };
    return reply.send({ success: true, message: 'Party updated successfully', party, data: party });
  } catch (error: any) {
    console.error('Update Party Error:', error);
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to update party.' });
  }
}

export async function deletePartyHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { id } = req.params as { id: string };
    const targetId = toDeterministicUuid(id);
    const pool = getDbPool();

    await pool.query(`DELETE FROM parties WHERE id = $1`, [targetId]);
    return reply.send({ success: true, message: 'Party deleted successfully' });
  } catch (error: any) {
    return reply.status(500).send({ success: false, message: error?.message || 'Failed to delete party.' });
  }
}
