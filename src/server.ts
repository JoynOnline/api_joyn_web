import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import { config } from './config/index.js';
import { writeDiagnostic } from './diagnostics/boot-log.js';
import { log, rootLogger, requestContext } from './logger/logger.js';
import { authRoutes } from './routes/auth.routes.js';
import { businessRoutes } from './routes/business.routes.js';
import { itemsRoutes } from './routes/items.routes.js';
import { locationsRoutes } from './routes/locations.routes.js';
import { partiesRoutes } from './routes/parties.routes.js';
import { salesRoutes } from './routes/sales.routes.js';
import { purchasesRoutes } from './routes/purchases.routes.js';
import { paymentsRoutes } from './routes/payments.routes.js';
import { barcodeRoutes } from './routes/barcode.routes.js';
import { rolesRoutes } from './routes/roles.routes.js';
import { teamRoutes } from './routes/team.routes.js';
import { reportsRoutes } from './routes/reports.routes.js';
import { syncRoutes } from './routes/sync.routes.js';
import { backupRoutes } from './routes/backup.routes.js';
import { notificationsRoutes } from './routes/notifications.routes.js';
import { remindersRoutes } from './routes/reminders.routes.js';
import { gstRoutes } from './routes/gst.routes.js';
import { expensesRoutes } from './routes/expenses.routes.js';
import { adminRoutes } from './routes/admin.routes.js';
import { formsRoutes } from './routes/forms.routes.js';
import {
  quotationsRoutes,
  creditNotesRoutes,
  debitNotesRoutes
} from './routes/estimates_returns.routes.js';
import {
  getPublicInvoiceHtmlHandler,
  getPublicInvoicePdfStreamHandler
} from './controllers/shares.controller.js';
import {
  getSystemHealthHandler,
  getSystemTelemetryHandler
} from './controllers/system.controller.js';
import { rateLimitMiddleware } from './middleware/rate_limit.middleware.js';
import { startBackupCronScheduler } from './services/backup_cron.service.js';
import { testDbConnection } from './db/connection.js';

process.on('uncaughtException', (err) => {
  writeDiagnostic('error', 'process.uncaught_exception', {
    name: err?.name,
    message: err?.message || String(err),
    stack: err?.stack,
  });
  process.exit(1);
});

process.on('unhandledRejection', (reason: any) => {
  writeDiagnostic('error', 'process.unhandled_rejection', {
    name: reason?.name,
    message: reason?.message || String(reason),
    stack: reason?.stack,
  });
});

// One shared Pino logger (src/logger/logger.ts): same JSON schema, redaction and sinks everywhere.
const fastify = Fastify({
  loggerInstance: rootLogger,
  genReqId: (req) => {
    const incoming = req.headers['x-request-id'];
    return typeof incoming === 'string' && incoming.trim() ? incoming.trim() : randomUUID();
  }
});

// Allow empty body when Content-Type is application/json (e.g. DELETE requests without payload)
fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  const raw = typeof body === 'string' ? body.trim() : '';
  if (!raw) {
    done(null, {});
    return;
  }
  try {
    done(null, JSON.parse(raw));
  } catch (err: any) {
    err.statusCode = 400;
    done(err, undefined);
  }
});

// Permanently redirect root domain joynonline.in / www.joynonline.in to https://joynonline.com
// Leaves api.joynonline.in, other subdomains, and localhost completely unaffected.
fastify.addHook('onRequest', async (request, reply) => {
  const rawHost = (request.headers.host || '').toLowerCase();
  const hostname = rawHost.split(':')[0].trim();
  if (hostname === 'joynonline.in' || hostname === 'www.joynonline.in') {
    return reply.redirect(`https://joynonline.com${request.url}`, 301);
  }
});

async function startServer() {
  try {
    // 1. Register CORS & JWT Plugins
    // NOTE: @fastify/cors v11 defaults to GET,HEAD,POST only, which makes browsers reject every PUT/PATCH/DELETE preflight
    // (the web app reported this as "Could not reach the server"). Allowed request headers are reflected by the plugin.
    await fastify.register(cors, {
      origin: '*',
      methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      maxAge: 86400
    });
    await fastify.register(jwt, { secret: config.jwtSecret });

    // 2. Production Security Hardening & Rate Limiting (Phase 12)
    // Registered first so every later hook and handler runs with this request's logger (reqId).
    fastify.addHook('onRequest', (req, _reply, done) => {
      // req.log is Fastify's child of rootLogger (same Pino instance, carries reqId)
      requestContext.enterWith({ log: req.log as unknown as typeof rootLogger });
      done();
    });
    fastify.addHook('onRequest', rateLimitMiddleware);
    fastify.addHook('onSend', async (req, reply) => {
      reply.header('X-Request-Id', req.id);
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('X-Frame-Options', 'DENY');
      reply.header('X-XSS-Protection', '1; mode=block');
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      reply.header('X-Download-Options', 'noopen');
      reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    });

    // 4xx is a client mistake (warn); only 5xx is a server fault (error, and it goes to error.log).
    fastify.addHook('onError', async (req, reply, error: any) => {
      const statusCode = error?.statusCode ?? reply.statusCode;
      const fields = { err: error, method: req.method, url: req.url.split('?')[0], statusCode };
      if (statusCode >= 500) req.log.error(fields, 'request.error');
      else req.log.warn(fields, 'request.client_error');
    });

    // 3. System Health & Telemetry Routes (Phase 12)
    fastify.get('/health', getSystemHealthHandler);
    fastify.get('/api/v1/health', getSystemHealthHandler);
    fastify.get('/api/v1/system/status', getSystemHealthHandler);
    fastify.get('/api/v1/system/telemetry', getSystemTelemetryHandler);

    // 4. Register Phase 1 to Phase 12 Routes
    await fastify.register(authRoutes, { prefix: '/api/v1/auth' });
    await fastify.register(businessRoutes, { prefix: '/api/v1/business' });
    await fastify.register(itemsRoutes, { prefix: '/api/v1/items' });
    await fastify.register(locationsRoutes, { prefix: '/api/v1/locations' });
    await fastify.register(partiesRoutes, { prefix: '/api/v1/parties' });
    await fastify.register(salesRoutes, { prefix: '/api/v1/sales' });
    await fastify.register(purchasesRoutes, { prefix: '/api/v1/purchases' });
    await fastify.register(purchasesRoutes, { prefix: '/api/v1/purchase' });
    await fastify.register(paymentsRoutes, { prefix: '/api/v1/payments' });
    await fastify.register(barcodeRoutes, { prefix: '/api/v1/barcode' });
    await fastify.register(rolesRoutes, { prefix: '/api/v1/roles' });
    await fastify.register(teamRoutes, { prefix: '/api/v1/team-members' });
    await fastify.register(teamRoutes, { prefix: '/api/v1/team' });
    await fastify.register(reportsRoutes, { prefix: '/api/v1/reports' });
    await fastify.register(syncRoutes, { prefix: '/api/v1/sync' });
    await fastify.register(backupRoutes, { prefix: '/api/v1/backup' });
    await fastify.register(backupRoutes, { prefix: '/api/v1/backups' });
    await fastify.register(notificationsRoutes, { prefix: '/api/v1/notifications' });
    await fastify.register(remindersRoutes, { prefix: '/api/v1/reminders' });
    await fastify.register(gstRoutes, { prefix: '/api/v1/reports/gst' });
    await fastify.register(gstRoutes, { prefix: '/api/v1/gst' });
    await fastify.register(expensesRoutes, { prefix: '/api/v1/expenses' });
    await fastify.register(quotationsRoutes, { prefix: '/api/v1/quotations' });
    await fastify.register(quotationsRoutes, { prefix: '/api/v1/estimates' });
    await fastify.register(creditNotesRoutes, { prefix: '/api/v1/credit-notes' });
    await fastify.register(debitNotesRoutes, { prefix: '/api/v1/debit-notes' });
    await fastify.register(formsRoutes, { prefix: '/api/v1/forms' }); // website Contact + Careers forms -> email

    await fastify.register(adminRoutes, { prefix: '/api/v1/admin' });

    // 4. Public Unauthenticated Document Share Routes
    fastify.get('/public/invoices/:token', getPublicInvoiceHtmlHandler);
    fastify.get('/public/invoices/:token/pdf', getPublicInvoicePdfStreamHandler);

    // 5. Test DB Connection asynchronously
    testDbConnection().catch(() => {});

    // 6. Listen on Host & Port
    await fastify.listen({ port: config.port, host: config.host });
    startBackupCronScheduler();
    writeDiagnostic('info', 'server.started', {
      host: config.host,
      port: config.port,
      nodeEnv: config.nodeEnv,
      nodeVersion: process.version,
    });
  } catch (err: any) {
    writeDiagnostic('error', 'server.start_failed', {
      name: err?.name,
      code: err?.code,
      message: err?.message || String(err),
      stack: err?.stack,
    });
    log.error({ err }, 'server.start_failed');
    process.exit(1);
  }
}

startServer();
