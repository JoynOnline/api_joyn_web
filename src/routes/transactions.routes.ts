import { FastifyInstance } from 'fastify';
import {
  getTransactionHistoryHandler,
  getTransactionDetailHandler
} from '../controllers/transactions.controller.js';
import { verifyBusinessAccess } from '../middleware/rbac.middleware.js';

export async function transactionsRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', async (req, reply) => {
    try {
      await req.jwtVerify();
    } catch (err) {
      return reply.status(401).send({ success: false, message: 'Unauthorized access.' });
    }
  });

  // Business membership is enforced here; module permissions are enforced per transaction type in the controller.
  fastify.addHook('preHandler', async (req, reply) => {
    const access = await verifyBusinessAccess(req, reply);
    if (!access) return reply;
  });

  fastify.get('/history', getTransactionHistoryHandler);
  fastify.get('/:type/:id', getTransactionDetailHandler);
}
