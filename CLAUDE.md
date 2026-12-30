# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

- Install: `npm ci`
- Dev server (auto-restart on change): `npm run dev` (runs `ts-node-dev --transpile-only src/server.ts`)
- Build: `npm run build` (runs `tsc`, then `scripts/write-build-info.cjs`, which writes `dist/build-info.json`)
- Run the compiled server: `npm start` (runs `node dist/server.js`)
- Database scripts: `npm run db:init`, `npm run db:migrate`, `npm run db:migrate:phases`. These are manual; the server never runs them.

There is no test, lint, or format script. `scripts/verify_live.cjs` is a manual smoke test against a live deployment, not a test runner. Check your change by building (`npm run build` must pass) and exercising the endpoint.

Config is read from `.env` (gitignored). Never copy its values into code, docs, or commits.

## Architecture

A single Fastify (v5) process with TypeScript, PostgreSQL via `pg`, and optional Redis. It is the backend for the JOYN web app (`joyn_web_app`) and the admin portal (`joyn_admin_app`).

**Request pipeline.** `src/server.ts` is the composition root. It registers CORS and JWT, then installs the global rate limiter and security headers, then mounts each route plugin under a prefix such as `/api/v1/sales`. Some prefixes are mounted twice on purpose (`/purchases` and `/purchase`, `/gst` and `/reports/gst`), so search for both when changing a route.

**Auth is per plugin, not global.** There is no global `jwtVerify` hook. Each route plugin verifies the JWT itself and then calls `verifyBusinessAccess()` from `src/middleware/rbac.middleware.ts`, which resolves the active business from `x-business-id` (or `businessId` query, or a fallback lookup) and checks owner or team-member permissions. Before assuming a route is protected, read its route file. Public routes are `/api/v1/auth/*`, `/api/v1/forms/*`, `/api/v1/admin/auth/login`, health and status endpoints, and `/public/invoices/:token`.

**Tenant scoping.** Every business-owned table has a `business_id`, and controllers put it in their SQL. A new query against tenant data must filter by `business_id` from `req.businessAccess`, never from the request body alone.

**Controllers hold the logic.** Routes (`src/routes/`) wire paths to handlers. Controllers (`src/controllers/`) parse input, run parameterized SQL through `getDbPool()` (from `src/db/connection.ts`), and shape the reply. There is no ORM and no repository layer, so schema changes must be made in the SQL in the controllers as well as in the DDL.

**Services are external I/O.** `src/services/` holds SMS/WhatsApp (Fast2SMS), SMTP mail, invoice PDF generation (pdfkit), and the backup cron scheduler started at boot. `src/redis/` wraps Redis with an in-process memory fallback, so code works without Redis.

**Sync.** `sync.controller.ts` serves `GET /api/v1/sync/pull?since=` (changed items, parties, sales, purchases, payments, expenses) and a push endpoint (`pushSyncHandler`, `POST` with `mutations`). The web app's `js/sync.js` polls the pull endpoint every 30 s.

**Schema is not auto-migrated.** `src/db/schema.sql` is only the base DDL. The `migrate_phase*.cjs` and related root scripts are run by hand. `team.controller.ts` also runs some `CREATE ... IF NOT EXISTS` DDL at request time. Check both before assuming a table or column exists.

**Build output is deployed.** `dist/` is gitignored, but the GitHub workflows run `npm run build` in CI and rsync the repo (including `dist/`) to the host. Run `npm run build` before debugging anything that looks like it runs old code.

For a fuller tour (route-to-controller table, naming conventions, source files with no call site), read `explain.md`. It is the existing codebase guide and is more detailed than this file.

## Deployment

- Push to `uat` → `.github/workflows/deploy.yml` builds and deploys to the UAT server (`uat.server`).
- Push to `main` → `.github/workflows/deploy-man.yml` deploys to production.
- Deploys exclude `.env`, `.htaccess`, `node_modules`, `.git`, `error_pages` and `tmp`. The host restarts Passenger by touching `tmp/restart.txt`.
- `DEPLOY-FIX.md` is a one-off runbook for a past incident. Do not treat its steps as the standard procedure.

## Things to avoid

- `src/config/index.ts` contains hard-coded fallback values for the JWT secret and SMS API keys, and some root-level scripts contain database connection details. Do not add new secrets to source, and prefer reading from env.
- `DB_PORT` defaults to `3306` in config, but the database is PostgreSQL (`5432`). Set `DB_PORT` explicitly.
