import type { FastifyRequest } from 'fastify';
import { getDbPool } from '../db/connection.js';

type SyncResponse = { success: boolean; message: string; summary?: Record<string, number | string | null> };

async function persistSyncResponse(
  req: FastifyRequest,
  endpoint: string,
  businessId: string | null | undefined,
  statusCode: number,
  response: SyncResponse
): Promise<void> {
  try {
    const userId = (req as any).user?.userId;
    await getDbPool().query(
      `INSERT INTO syncerror (user_id, business_id, endpoint, status_code, response, ip)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [userId == null ? null : String(userId), businessId == null ? null : String(businessId), endpoint, statusCode, JSON.stringify(response), req.ip]
    );
  } catch (error) {
    console.error('[syncerror] Could not save response:', error);
  }
}

export async function saveSyncResponse(
  req: FastifyRequest,
  endpoint: string,
  businessId: string | null | undefined,
  statusCode: number,
  response: { success: false; message: string }
): Promise<void> {
  return persistSyncResponse(req, endpoint, businessId, statusCode, response);
}

export async function saveSyncSuccessResponse(
  req: FastifyRequest,
  endpoint: string,
  businessId: string | null | undefined,
  response: { success: true; message: string; summary?: Record<string, number | string | null> }
): Promise<void> {
  return persistSyncResponse(req, endpoint, businessId, 200, response);
}