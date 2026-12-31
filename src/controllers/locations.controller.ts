import { FastifyRequest, FastifyReply } from 'fastify';
import { getDbPool } from '../db/connection.js';

function isUuid(val: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}

// Items soft-deleted through sync no longer count as using a location. Read via
// to_jsonb because is_deleted is not present in every database (see schema.sql).
const ACTIVE_ITEM_SQL = `COALESCE(to_jsonb(i)->>'is_deleted', '0') NOT IN ('1', 'true')`;

/**
 * Deletes a location unless active items still use it. Returns null when deleted,
 * otherwise the conflict. Shared by DELETE /locations and the offline sync push.
 */
export async function deleteLocationIfUnused(
  db: { query: (sql: string, params: any[]) => Promise<any> },
  businessId: string,
  name: string
) {
  // Check and delete in one statement: a location still assigned to items is kept.
  const result = await db.query(
    `WITH in_use AS (
       SELECT COUNT(*)::int AS count
       FROM items i
       WHERE i.business_id = $2::uuid
         AND LOWER(TRIM(i.location)) = LOWER(TRIM($1::text))
         AND ${ACTIVE_ITEM_SQL}
     ), deleted AS (
       DELETE FROM locations
       WHERE business_id = $2::uuid
         AND LOWER(TRIM(name)) = LOWER(TRIM($1::text))
         AND (SELECT count FROM in_use) = 0
     )
     SELECT count FROM in_use`,
    [name, businessId]
  );

  const itemCount: number = result.rows[0].count;
  if (itemCount === 0) return null;
  return {
    code: 'LOCATION_IN_USE',
    itemCount,
    message: `"${name.trim()}" is assigned to ${itemCount} item${itemCount === 1 ? '' : 's'}. Move them to another location before deleting it.`,
  };
}

export async function getLocationsHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const access = (req as any).businessAccess;
    const businessId =
      access?.businessId ||
      (req.headers['x-business-id'] as string) ||
      (req.query as any)?.businessId;

    if (!businessId) {
      return reply.status(400).send({ success: false, message: 'Active business ID required.' });
    }

    const pool = getDbPool();

    const res = await pool.query(
      `SELECT id, business_id, name, created_at
       FROM locations
       WHERE business_id = $1::uuid
       ORDER BY LOWER(name) ASC`,
      [businessId]
    );

    const locations = res.rows.map((r: any) => ({
      id: r.id,
      businessId: r.business_id,
      name: r.name,
      createdAt: r.created_at,
    }));

    return reply.send({ success: true, locations });
  } catch (error: any) {
    return reply.status(500).send({
      success: false,
      message: error?.message || 'Failed to fetch locations.',
    });
  }
}

export async function createLocationHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const access = (req as any).businessAccess;
    const businessId = access?.businessId || (req.headers['x-business-id'] as string);
    const body = (req.body as any) || {};
    const name = String(body.name || '').trim();

    if (!businessId) {
      return reply.status(400).send({ success: false, message: 'Active business ID required.' });
    }
    if (!name) {
      return reply.status(400).send({ success: false, message: 'Location name is required.' });
    }

    const pool = getDbPool();

    // The no-op update lets RETURNING give back an existing row; xmax = 0 means newly inserted.
    const result = await pool.query(
      `INSERT INTO locations (business_id, name)
       VALUES ($1::uuid, $2)
       ON CONFLICT (business_id, LOWER(TRIM(name)))
       DO UPDATE SET name = locations.name
       RETURNING id, business_id, name, created_at, (xmax = 0) AS created`,
      [businessId, name]
    );
    const row = result.rows[0];

    const location = {
      id: row.id,
      businessId: row.business_id,
      name: row.name,
      createdAt: row.created_at,
    };

    return reply.status(row.created ? 201 : 200).send({
      success: true,
      item: location,
      location,
    });
  } catch (error: any) {
    return reply.status(500).send({
      success: false,
      message: error?.message || 'Failed to create location.',
    });
  }
}

export async function deleteLocationHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const access = (req as any).businessAccess;
    const businessId = access?.businessId || (req.headers['x-business-id'] as string);
    const { id } = req.params as { id: string };
    const decoded = decodeURIComponent(id || '').trim();

    if (!businessId || !decoded) {
      return reply.status(400).send({ success: false, message: 'Business ID and location identifier are required.' });
    }

    const pool = getDbPool();

    // Items reference a location by name, so resolve an id to its name first.
    let name = decoded;
    if (isUuid(decoded)) {
      const found = await pool.query(
        `SELECT name FROM locations WHERE id = $1::uuid AND business_id = $2::uuid`,
        [decoded, businessId]
      );
      if (found.rows.length === 0) {
        return reply.send({ success: true, message: 'Location deleted.' });
      }
      name = found.rows[0].name;
    }

    const conflict = await deleteLocationIfUnused(pool, businessId, name);
    if (conflict) {
      return reply.status(409).send({ success: false, ...conflict });
    }

    return reply.send({ success: true, message: 'Location deleted.' });
  } catch (error: any) {
    return reply.status(500).send({
      success: false,
      message: error?.message || 'Failed to delete location.',
    });
  }
}
