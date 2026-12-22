import type { FastifyRequest, FastifyReply } from 'fastify';
import { adminConfig } from '../config/admin.config.js';

export async function requireSuperAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!adminConfig.ready) {
    return reply.code(503).send({ success: false, message: 'Admin sign-in is not configured.' });
  }
  try {
    await (req as any).adminJwtVerify();
  } catch {
    return reply.code(401).send({ success: false, message: 'Session expired. Please sign in again.' });
  }
  const user = (req as any).user;
  if (!user || user.role !== 'superadmin' || user.email !== adminConfig.email || user.userId) {
    return reply.code(403).send({ success: false, message: 'Super admin access only.' });
  }
}
