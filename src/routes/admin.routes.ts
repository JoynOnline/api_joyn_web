import type { FastifyInstance } from 'fastify';
import jwt from '@fastify/jwt';
import { randomBytes } from 'node:crypto';
import { adminConfig } from '../config/admin.config.js';
import { requireSuperAdmin } from '../middleware/admin_auth.middleware.js';
import { adminLoginHandler, adminMeHandler, listTenantsHandler, getTenantHandler, listSyncResponsesHandler } from '../controllers/admin.controller.js';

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
    secured.get('/sync/failures', {
      schema: {
        tags: ['Admin'],
        summary: 'List sync monitor responses',
        description: 'Returns recent client sync successes and failures for the admin sync monitor.',
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    tenant: { type: 'string' },
                    businessId: { type: 'string', nullable: true },
                    userId: { type: 'string', nullable: true },
                    device: { type: 'string' },
                    endpoint: { type: 'string' },
                    statusCode: { type: 'integer' },
                    success: { type: 'boolean' },
                    error: { type: 'string' },
                    records: { type: 'integer' },
                    summary: { type: 'object', additionalProperties: true },
                    at: { type: 'string', format: 'date-time' }
                  }
                }
              },
              total: { type: 'integer' },
              page: { type: 'integer' },
              limit: { type: 'integer' },
              status: { type: 'string', enum: ['all', 'success', 'failed'] }
            }
          }
        }
      }
    }, listSyncResponsesHandler);
  });
}
