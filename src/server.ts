import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from './config/index.js';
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

const fastify = Fastify({ logger: true });

function getRouteTag(url: string) {
  const apiPath = url.replace(/^\/api\/v1\//, '');
  const name = apiPath.split('/')[0] || 'System';
  return name
    .split(/[-_]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function getRouteSummary(handlerName: string, method: string, url: string) {
  const words = handlerName
    .replace(/Handler$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : `${method} ${url}`;
}

function isPublicRoute(url: string) {
  return url === '/health' ||
    url === '/api/v1/health' ||
    url === '/api/v1/system/status' ||
    url === '/api/v1/system/telemetry' ||
    url.startsWith('/api/v1/auth/') ||
    url === '/api/v1/admin/auth/login' ||
    url.startsWith('/api/v1/forms/') ||
    url.startsWith('/public/invoices/');
}

const queryParametersByHandler: Record<string, string[]> = {
  listTenantsHandler: ['q', 'status', 'page', 'limit'],
  listSyncResponsesHandler: ['status', 'page', 'limit'],
  searchBarcodeHandler: ['code', 'q', 'businessId'],
  getItemsHandler: ['businessId'],
  getItemByIdHandler: ['businessId'],
  getBusinessProfileHandler: ['businessId'],
  listBackupsHandler: ['businessId'],
  getBackupByIdHandler: ['businessId'],
  deleteBackupHandler: ['businessId'],
  downloadBackupHandler: ['businessId'],
  getBackupSettingsHandler: ['businessId'],
  listQuotationsHandler: ['status', 'limit', 'businessId'],
  listCreditNotesHandler: ['limit', 'businessId'],
  listDebitNotesHandler: ['limit', 'businessId'],
  listExpensesHandler: ['category', 'startDate', 'endDate', 'limit', 'businessId'],
  getExpenseSummaryHandler: ['businessId'],
  getGstr1Handler: ['startDate', 'endDate', 'businessId'],
  getGstr2Handler: ['startDate', 'endDate', 'businessId'],
  getGstr3bHandler: ['startDate', 'endDate', 'businessId'],
  getGstr9Handler: ['startDate', 'endDate', 'businessId'],
  getHsnSummaryHandler: ['startDate', 'endDate', 'businessId'],
  getPartiesHandler: ['businessId', 'partyType'],
  listNotificationsHandler: ['limit', 'type'],
  getPaymentsHandler: ['businessId', 'partyId'],
  getPurchaseOrdersHandler: ['businessId'],
  getOverdueDebtorsHandler: ['businessId'],
  listRemindersHistoryHandler: ['limit', 'businessId'],
  getDayBookHandler: ['date', 'businessId'],
  getProfitAndLossHandler: ['startDate', 'endDate', 'businessId'],
  getBalanceSheetHandler: ['asOfDate', 'businessId'],
  getCashFlowHandler: ['startDate', 'endDate', 'businessId'],
  getBillWiseProfitHandler: ['startDate', 'endDate', 'businessId'],
  getPartyStatementHandler: ['startDate', 'endDate', 'businessId'],
  getGstSummaryHandler: ['startDate', 'endDate', 'businessId'],
  getExecutiveAnalyticsHandler: ['startDate', 'endDate', 'partyId', 'category', 'paymentMode', 'businessId'],
  getItemAnalyticsHandler: ['startDate', 'endDate', 'category', 'search', 'type', 'businessId'],
  getPartyAnalyticsHandler: ['startDate', 'endDate', 'type', 'search', 'businessId'],
  getAllTransactionsHandler: ['startDate', 'endDate', 'partyId', 'txnType', 'businessId'],
  getWhatsAppShareLinkHandler: ['businessId'],
  getSalesInvoicePdfHandler: ['businessId'],
  getInventoryHealthHandler: ['businessId'],
  getAllPartiesReportHandler: ['businessId'],
  getExpensesHandler: ['businessId'],
  getRolesHandler: ['businessId'],
  getSalesOrdersHandler: ['businessId', 'partyId', 'startDate', 'endDate'],
  pullSyncHandler: ['since'],
  getTeamMembersHandler: ['businessId'],
  getActivityLogsHandler: ['period', 'startDate', 'endDate', 'businessId']
};

const bodyParametersByHandler: Record<string, string[]> = {
  adminLoginHandler: ['email', 'password', 'code'],
  sendOtpHandler: ['phoneNumber'],
  verifyOtpHandler: ['phoneNumber', 'otp'],
  googleAuthHandler: ['code', 'redirectUri', 'idToken', 'id_token', 'googleIdToken', 'credential', 'serverAuthCode', 'server_auth_code', 'authCode', 'authorizationCode', 'googleAccessToken', 'access_token', 'accessToken', 'displayName'],
  createBusinessHandler: ['id', 'businessId', 'businessName', 'ownerName', 'gstNumber', 'businessType', 'businessCategory', 'phone1', 'email', 'address', 'state', 'status'],
  updateBusinessBrandingHandler: ['businessName', 'ownerName', 'gstNumber', 'phone1', 'email', 'address', 'state', 'city', 'pincode', 'bankName', 'accountNumber', 'ifscCode', 'branchName', 'upiId', 'invoiceTheme', 'invoiceColorHex', 'invoiceTerms', 'showUpiQr', 'logoUrl', 'signatureUrl', 'businessType', 'businessCategory', 'phone2', 'website', 'country', 'description', 'booksStartDate', 'showGstOnCard', 'showBusinessTypeOnCard', 'showCategoryOnCard'],
  uploadBusinessLogoHandler: ['logo', 'logoUrl', 'imageBase64'],
  uploadBusinessSignatureHandler: ['signature', 'signatureUrl', 'imageBase64'],
  createItemHandler: ['id', 'businessId', 'name', 'sku', 'barcode', 'unit', 'category', 'hsnSac', 'location', 'purchasePrice', 'sellingPrice', 'salePriceTaxMode', 'purchasePriceTaxMode', 'discountOnSalePrice', 'discountType', 'taxRateLabel', 'taxRatePercent', 'stock', 'minStockAlert', 'itemNumber', 'item_number', 'itemCode', 'item_code'],
  updateItemHandler: ['name', 'sku', 'barcode', 'unit', 'category', 'hsnSac', 'location', 'purchasePrice', 'sellingPrice', 'salePriceTaxMode', 'purchasePriceTaxMode', 'discountOnSalePrice', 'discountType', 'taxRateLabel', 'taxRatePercent', 'stock', 'minStockAlert'],
  createPartyHandler: ['id', 'businessId', 'name', 'category', 'contactNumber', 'phone', 'email', 'address', 'city', 'openingBalance', 'balanceType', 'creditLimit', 'partyType', 'priorityLevel', 'avatarIndex', 'partyNumber', 'party_number', 'partyCode', 'party_code'],
  updatePartyHandler: ['name', 'category', 'contactNumber', 'phone', 'email', 'address', 'city', 'openingBalance', 'balanceType', 'creditLimit', 'partyType', 'priorityLevel', 'avatarIndex'],
  createPaymentHandler: ['id', 'businessId', 'date', 'partyId', 'partyName', 'partyPhone', 'receivedAmount', 'paymentType', 'isPaymentOut'],
  createPurchaseOrderHandler: ['id', 'businessId', 'date', 'dueDate', 'partyName', 'partyId', 'items', 'totalAmount', 'orderNo', 'order_no'],
  updatePurchaseOrderHandler: ['totalAmount', 'items', 'orderNo', 'partyId', 'date', 'dueDate', 'partyName'],
  createSaleOrderHandler: ['id', 'businessId', 'date', 'paymentMode', 'isOneTimeCustomer', 'partyId', 'customerName', 'customerPhone', 'items', 'totalAmount', 'receivedAmount', 'paymentType', 'stateOfSupply', 'description', 'termsAndConditions', 'invoiceNo', 'invoice_no'],
  updateSaleOrderHandler: ['totalAmount', 'receivedAmount', 'items', 'invoiceNo', 'partyId', 'isOneTimeCustomer', 'date', 'paymentMode', 'customerName', 'customerPhone', 'paymentType', 'stateOfSupply', 'description', 'termsAndConditions', 'invoice_no'],
  createQuotationHandler: ['date', 'expiryDate', 'partyId', 'customerName', 'partyName', 'customerPhone', 'partyPhone', 'items', 'totalAmount', 'subtotal', 'taxAmount', 'discountAmount', 'notes'],
  updateQuotationStatusHandler: ['status'],
  createCreditNoteHandler: ['date', 'partyId', 'customerName', 'partyName', 'originalInvoiceNo', 'invoiceNo', 'items', 'returnAmount', 'totalAmount', 'reason', 'refundMode'],
  createDebitNoteHandler: ['date', 'partyId', 'supplierName', 'partyName', 'originalOrderNo', 'purchaseNo', 'invoiceNo', 'items', 'returnAmount', 'totalAmount', 'reason'],
  createExpenseHandler: ['category', 'expenseCategory', 'type', 'expenseType', 'amount', 'paymentMode', 'payment_mode', 'notes', 'date', 'expenseDate'],
  updateBackupSettingsHandler: ['autoBackupEnabled', 'frequency', 'retentionDays'],
  createBackupHandler: ['businessId', 'backupName', 'deviceName', 'backupType', 'data'],
  restoreBackupHandler: ['businessId'],
  triggerManualCronBackupHandler: ['businessId'],
  generateBarcodeHandler: ['businessId', 'code', 'name'],
  registerDeviceTokenHandler: ['token', 'deviceType'],
  createNotificationHandler: ['title', 'body', 'type', 'data'],
  sendPaymentReminderHandler: ['businessId', 'partyId', 'channel', 'customNote'],
  createRoleHandler: ['name', 'accessSales', 'accessPurchase', 'accessInventory', 'accessReports', 'accessAdmin', 'accessPartyDetails'],
  updateRoleHandler: ['name', 'accessSales', 'accessPurchase', 'accessInventory', 'accessReports', 'accessAdmin', 'accessPartyDetails'],
  createTeamMemberHandler: ['businessId', 'name', 'phone', 'email', 'roleId', 'roleName'],
  updateTeamMemberHandler: ['name', 'phone', 'email', 'roleId', 'roleName', 'photoPath', 'isActive'],
  toggleMemberStatusHandler: ['isActive'],
  respondToInvitationHandler: ['action', 'deviceInfo'],
  pushSyncHandler: ['businessId', 'mutations'],
  contactFormHandler: ['name', 'phone', 'email', 'topic', 'message', 'businessName', 'businessType', 'preferredContact', 'utm', 'page', 'referrer', 'website', '_honey'],
  careersFormHandler: ['name', 'phone', 'email', 'jobTitle', 'jobId', 'why', 'portfolio', 'consent', 'cv', 'pageUrl']
};

function getInputProperty(name: string) {
  if (['items', 'mutations'].includes(name)) {
    return { type: 'array', items: { type: 'object', additionalProperties: true } };
  }
  if (['utm', 'data'].includes(name)) {
    return { type: 'object', additionalProperties: true };
  }
  if (['isPaymentOut', 'isOneTimeCustomer', 'autoBackupEnabled', 'showUpiQr', 'isActive'].includes(name)) {
    return { type: 'boolean' };
  }
  if (['purchasePrice', 'sellingPrice', 'discountOnSalePrice', 'taxRatePercent', 'stock', 'minStockAlert', 'openingBalance', 'creditLimit', 'avatarIndex', 'receivedAmount', 'totalAmount', 'subtotal', 'taxAmount', 'discountAmount', 'returnAmount', 'amount', 'retentionDays', 'invoiceNo'].includes(name)) {
    return { type: 'number' };
  }
  return { type: 'string' };
}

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

    fastify.addHook('onRoute', (routeOptions) => {
      const method = Array.isArray(routeOptions.method)
        ? routeOptions.method.join('_')
        : routeOptions.method;
      const tag = getRouteTag(routeOptions.url);
      const summary = getRouteSummary(routeOptions.handler.name, method, routeOptions.url);
      const schema = routeOptions.schema ?? {};
      const operationId = `${method}_${routeOptions.url}`
        .replace(/:[^/]+/g, 'param')
        .replace(/[^a-zA-Z0-9]+/g, '_')
        .replace(/^_|_$/g, '')
        .toLowerCase();

      routeOptions.schema = {
        ...schema,
        tags: schema.tags ?? [tag],
        summary: schema.summary ?? summary,
        description: schema.description ?? `${summary} for the ${tag} API.`,
        operationId: schema.operationId ?? operationId,
        security: schema.security ?? (isPublicRoute(routeOptions.url) ? [] : [{ bearerAuth: [] }])
      };
    });

    await fastify.register(swagger, {
      openapi: {
        info: {
          title: 'JOYN Backend API',
          description: 'Interactive documentation for the JOYN backend API.',
          version: '1.0.0'
        },
        components: {
          securitySchemes: {
            bearerAuth: {
              type: 'http',
              scheme: 'bearer',
              bearerFormat: 'JWT'
            }
          }
        }
      },
      transform: ({ schema, url, route }) => {
        const parameterNames = Array.from(url.matchAll(/:([A-Za-z0-9_]+)/g), (match) => match[1]);
        const params = schema.params ?? (parameterNames.length
          ? {
              type: 'object',
              properties: Object.fromEntries(parameterNames.map((name) => [name, { type: 'string' }])),
              required: parameterNames
            }
          : undefined);
        const handlerName = route.handler.name;
        const queryParameters = queryParametersByHandler[handlerName] ?? [];
        const bodyParameters = bodyParametersByHandler[handlerName] ?? [];
        const method = Array.isArray(route.method) ? route.method : [route.method];
        const isMultipartBody = handlerName === 'careersFormHandler';
        const querystring = schema.querystring ?? (queryParameters.length
          ? {
              type: 'object',
              properties: Object.fromEntries(queryParameters.map((name) => [
                name,
                { type: ['page', 'limit'].includes(name) ? 'integer' : 'string' }
              ]))
            }
          : undefined);
        const headers = schema.headers ?? (
          url.startsWith('/api/v1/') &&
          !url.startsWith('/api/v1/admin/') &&
          !isPublicRoute(url)
            ? {
                type: 'object',
                properties: {
                  'x-business-id': {
                    type: 'string',
                    description: 'Optional business context. Uses the authenticated business when omitted.'
                  }
                }
              }
            : undefined
        );
        const body = schema.body ?? (bodyParameters.length && method.some((value) => ['POST', 'PUT', 'PATCH'].includes(value))
          ? {
              type: 'object',
              properties: Object.fromEntries(bodyParameters.map((name) => [
                name,
                isMultipartBody && name === 'cv'
                  ? { type: 'string', format: 'binary' }
                  : getInputProperty(name)
              ])),
              additionalProperties: true
            }
          : undefined);

        return {
          url,
          schema: {
            ...schema,
            ...(params ? { params } : {}),
            ...(querystring ? { querystring } : {}),
            ...(headers ? { headers } : {}),
            ...(body ? { body } : {}),
            ...(isMultipartBody ? { consumes: ['multipart/form-data'] } : {})
          }
        };
      }
    });
    await fastify.register(swaggerUi, {
      routePrefix: '/documentation',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: true
      }
    });

    // 2. Production Security Hardening & Rate Limiting (Phase 12)
    fastify.addHook('onRequest', rateLimitMiddleware);
    fastify.addHook('onSend', async (req, reply) => {
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('X-Frame-Options', 'DENY');
      reply.header('X-XSS-Protection', '1; mode=block');
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      reply.header('X-Download-Options', 'noopen');
      reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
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
    console.log(`\n🚀 JOYN Backend API Server running at http://${config.host}:${config.port}`);
    console.log(`📚 API documentation available at http://${config.host}:${config.port}/documentation`);
    console.log(`📌 Phase 1 & 2 Endpoints Live:`);
    console.log(`   - Auth, Business, Items, Parties`);
    console.log(`📌 Phase 3 Endpoints Live:`);
    console.log(`   - POST/GET /api/v1/sales/orders (Sales Invoicing & Stock Deduction)`);
    console.log(`   - POST/GET /api/v1/purchases/orders (Purchase Orders & Stock Addition)`);
    console.log(`   - POST/GET /api/v1/payments (Payments Ledger)`);
    console.log(`📌 Phase 4 Endpoints Live:`);
    console.log(`   - GET /api/v1/barcode/search & POST /api/v1/barcode/generate`);
    console.log(`   - GET /api/v1/sales/orders/:id/pdf (GST Tax Invoice PDF Generator)`);
    console.log(`   - GET /api/v1/sales/orders/:id/whatsapp-share (WhatsApp Message & Deep Link)`);
    console.log(`   - GET /public/invoices/:token (Public Online Customer Invoice Portal)\n`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

startServer();
