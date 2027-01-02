import type { FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { randomBytes } from 'node:crypto';
import { adminConfig } from '../config/admin.config.js';
import { requireSuperAdmin } from '../middleware/admin_auth.middleware.js';
import { adminLoginHandler, adminMeHandler, listTenantsHandler, getTenantHandler } from '../controllers/admin.controller.js';
import {
  listUsersHandler, getUserHandler, listUserBusinessesHandler, listUserActivityHandler, listUserLoginsHandler,
} from '../controllers/admin_users.controller.js';

export async function adminRoutes(fastify: FastifyInstance) {
  // Independent namespace AND signing key. Customer tokens cannot access admin routes.
  await fastify.register(jwt, {
    namespace: 'admin',
    secret: adminConfig.ready ? adminConfig.jwtSecret : randomBytes(48).toString('hex'),
    sign: { iss: 'joyn-admin', aud: 'joyn-admin-panel' },
    verify: { allowedIss: 'joyn-admin', allowedAud: 'joyn-admin-panel' },
  });
  fastify.addHook('onSend', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
  });
  fastify.post('/auth/login', adminLoginHandler);
  await fastify.register(async (secured) => {
    secured.addHook('onRequest', requireSuperAdmin);
    secured.get('/me', adminMeHandler);
    secured.get('/tenants', listTenantsHandler);
    secured.get('/tenants/:id', getTenantHandler);
    secured.get('/users', listUsersHandler);
    secured.get('/users/:id', getUserHandler);
    secured.get('/users/:id/businesses', listUserBusinessesHandler);
    secured.get('/users/:id/activity', listUserActivityHandler);
    secured.get('/users/:id/logins', listUserLoginsHandler);
  });
}
