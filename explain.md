# JOYN Backend Codebase Guide

This guide describes the checked-in source and configuration in this repository. Generated output (`dist/` and `dist.bak_*`), dependencies (`node_modules/`), and Git internals are not treated as application source. Environment-variable names are discussed where useful, but secret values are intentionally omitted.

## 1. How to read the project

The application is a single Fastify process with domain-grouped route plugins and controller handlers. Most request-time business logic lives in controllers and issues parameterized SQL directly through a shared PostgreSQL pool. A small `services/` layer owns reusable integrations and background work; shared request authorization, configuration, cache and utilities live outside the domain folders.

The main dependency direction is:

```text
src/server.ts
  -> config, Fastify plugins, route plugins, shared middleware, startup services
route plugins
  -> controller handlers + business-access middleware
controllers
  -> PostgreSQL pool, selected services, selected utilities
services / middleware / utilities
  -> configuration, PostgreSQL, Redis, or third-party libraries as needed
```

There is no automatic route discovery, central dependency-injection container, repository/ORM layer, or separate domain-model package in the current source.

## 2. Directory and file map

| Location | Responsibility and why it is separate |
| --- | --- |
| `src/server.ts` | Composition root: creates Fastify, registers global plugins and hooks, mounts route plugins with prefixes, exposes a few direct routes, and starts the server and backup scheduler. Keeping explicit registration here makes the public API surface visible in one place. |
| `src/routes/` | Feature-level Fastify plugins. Each exports an async registration function and declares paths, handlers, and (usually) local JWT/business-access hooks. This separates HTTP wiring and authorization policy from handler implementation. |
| `src/controllers/` | Request handlers and most domain/business behavior. Controllers parse request data, query PostgreSQL, and shape replies. This is not a thin-controller / rich-service architecture: most feature logic remains here. |
| `src/middleware/` | Cross-route request policy. `rbac.middleware.ts` resolves a tenant and role permissions; `rate_limit.middleware.ts` implements process-local IP request buckets. |
| `src/db/` | PostgreSQL access and the base DDL. `connection.ts` creates the shared `pg.Pool`; `schema.sql` describes an initial set of tables, not every table the current application uses. |
| `src/config/` | Environment loading and the exported runtime configuration object. Other modules import `config` rather than independently parsing most environment settings. |
| `src/redis/` | Redis client and cache API, with an in-process memory fallback. The SMS/OTP service uses this abstraction rather than importing `ioredis` itself. |
| `src/services/` | Reusable integrations or work that is not tied to one HTTP route: SMTP mail, SMS/WhatsApp vendor calls, invoice PDF rendering, and automated backup scheduling. |
| `src/utils/` | Small shared conversions used by multiple controllers, such as date formatting and UUID normalization. |
| `src/diagnostics/` | Contains `boot-log.ts`, a file/stdout diagnostic writer intended for hosting environments. No current TypeScript source imports or calls it, so it is not part of the observed startup flow. |
| `scripts/` | Build and live-verification helpers. They are outside `src/` and are not compiled by the TypeScript `include` setting. |
| `error_pages/` | Static hosting-level error response. `503.html` explains the hosting resource-limit condition; it is not an API handler. |
| `tmp/` | Contains an empty Passenger restart marker (`restart.txt`); touching it is a hosting-process operation, not application data. |

### Domain route-to-controller map

The pairing is explicit in the route files; the table below is a guide to the existing wiring, not a claim that every route has the same authorization policy.

| Route plugin | Controller(s) | Main feature |
| --- | --- | --- |
| `auth.routes.ts` | `auth.controller.ts` | OTP, Google login and logout |
| `business.routes.ts` | `business.controller.ts` | Businesses, profiles and branding |
| `items.routes.ts` | `items.controller.ts` | Inventory items |
| `parties.routes.ts` | `parties.controller.ts` | Customers and suppliers |
| `sales.routes.ts` | `sales.controller.ts`, `shares.controller.ts` | Sales orders, invoice PDF and share links |
| `purchases.routes.ts` | `purchases.controller.ts` | Purchase orders |
| `payments.routes.ts` | `payments.controller.ts` | Payments |
| `barcode.routes.ts` | `barcode.controller.ts` | Barcode search and generation |
| `roles.routes.ts` | `roles.controller.ts` | Business roles and permissions |
| `team.routes.ts` | `team.controller.ts` | Team membership, activity and sessions |
| `reports.routes.ts` | `reports.controller.ts` | Financial, operational and analytics reports |
| `sync.routes.ts` | `sync.controller.ts` | Client push/pull synchronization |
| `backup.routes.ts` | `backup.controller.ts` | User-triggered backup management |
| `notifications.routes.ts` | `notifications.controller.ts` | Notifications and low-stock checks |
| `reminders.routes.ts` | `reminders.controller.ts` | Payment reminders |
| `gst.routes.ts` | `gst.controller.ts` | GST reports and GSTIN lookup |
| `expenses.routes.ts` | `expenses.controller.ts` | Expenses |
| `forms.routes.ts` | `forms.controller.ts` | Website contact and careers submissions |
| `estimates_returns.routes.ts` | `estimates_returns.controller.ts` | Quotations/estimates and credit/debit notes |

`system.controller.ts` is an exception: `server.ts` registers its health and telemetry handlers directly, not through a `system.routes.ts` file. `shares.controller.ts` is also used directly by `server.ts` for public invoice URLs, in addition to sales routes.

### Request flow and tenant boundaries

1. `src/server.ts` installs CORS and JWT plugins, then global rate limiting and response security headers.
2. The server explicitly registers each route plugin with a prefix. A plugin's own hooks apply to routes in that plugin; there is no one global `jwtVerify()` hook. For example, `src/routes/sales.routes.ts` verifies the JWT at plugin scope and then calls `verifyBusinessAccess(..., 'access_sales')`. `src/routes/items.routes.ts` makes the inventory permission check per operation because reading and mutating items have different requirements.
3. `src/middleware/rbac.middleware.ts` reads the authenticated user and the active business from `x-business-id` or a query parameter (with a fallback lookup when absent), checks owner/team membership and role flags, and stores the result on `req.businessAccess`.
4. Controllers generally obtain `getDbPool()` and perform the feature's SQL work. Many queries are explicitly scoped with `business_id`; several controllers also consume `req.businessAccess`.

The exact hooks vary by plugin, so inspect the route file before assuming that every handler is authenticated in the same way. The auth and forms plugins do not use the same tenant-access pattern as sales/inventory. `server.ts` also has public invoice HTML/PDF routes at `/public/invoices/:token`; they are not mounted under `/api/v1` and are intentionally wired separately from the authenticated sales plugin.

## 3. File naming: project conventions versus tool artifacts

The suffixes are local naming conventions, not special TypeScript or Fastify syntax:

| Pattern | Example | Observed use |
| --- | --- | --- |
| `*.routes.ts` | `src/routes/sales.routes.ts` | Fastify plugin that declares paths and connects them to handlers. |
| `*.controller.ts` | `src/controllers/sales.controller.ts` | Handler functions and feature logic. |
| `*.middleware.ts` | `src/middleware/rbac.middleware.ts` | Shared request checks/hooks. |
| `*.service.ts` | `src/services/pdf.service.ts` | Reusable operation or integration. |
| `*.utils.ts` | `src/utils/common.utils.ts` | Shared conversion/helper functions. |
| `index.ts` | `src/config/index.ts` | The configuration module's entry point. The server imports it as `./config/index.js`; it is not a project-wide barrel exporting every module. |
| `.cjs` | `scripts/write-build-info.cjs` | Explicit CommonJS Node script, run directly by Node rather than included in `src` compilation. |
| `._name` | `src/config/._index.ts`, `._src` | AppleDouble metadata sidecars, not source files. |

There is one real `src/config/index.ts` and a matching `src/config/._index.ts` sidecar. The `._*` files in this checkout are small binary files with the AppleDouble `Mac OS X` metadata signature; they are not alternative implementations, exports, or TypeScript syntax. They are present alongside many real source files and are tracked in the repository, but no imports refer to them. The same applies to the root `._src` / `._dist` and directory sidecars such as `src/._controllers`.

No actual source files begin with a single `_` in the checked-in `src/` tree. A leading dot-underscore here is an operating-system metadata naming artifact, not a JOYN/Fastify convention. Do not edit an AppleDouble sidecar as if it were the adjacent `.ts` file.

Other conventions and absences worth noting:

* There is no `types.ts`, `constants.ts`, or Fastify `schema.ts` in the current source tree. Types/interfaces are declared near their consumers (for example `BusinessAccessContext` in `rbac.middleware.ts` and `InvoicePdfData` in `pdf.service.ts`); constants are local to files.
* `src/db/schema.sql` is actual PostgreSQL DDL, not a Fastify request/response schema.
* There is no broad `index.ts` barrel in `routes/`, `controllers/`, or `services/`; `server.ts` imports named modules directly.
* Internal TypeScript imports use `.js` extensions (for example `../db/connection.js`). This is compatible with NodeNext resolution: TypeScript resolves the source while the emitted Node runtime path remains `.js`. The extension is not a requirement imposed by Fastify.
* `_` in feature names such as `estimates_returns.controller.ts` and `estimates_returns.routes.ts` is simply part of this project's descriptive name.

## 4. Similar-looking files and apparent duplication

### `gst.controller.ts` versus `gstin.controller.ts`

Both export the same family of GST report/lookup handlers and have very similar report code. The active `src/routes/gst.routes.ts` imports handlers from `gst.controller.ts`; no current source import references `gstin.controller.ts`. In addition, `tsconfig.json` explicitly excludes `src/controllers/gstin.controller.ts`, and `DEPLOY-FIX.md` describes it as a stray non-compiling file. The two files are not byte-identical: the GSTIN lookup implementation differs.

The evidence supports treating `gst.controller.ts` as the wired implementation and `gstin.controller.ts` as an excluded, currently unused alternate/duplicate. The repository does not establish why the alternate was retained. It is therefore an observation, not a deletion recommendation.

### Base schema versus migration scripts

`src/db/schema.sql` provides an initial PostgreSQL schema (users, business profiles, roles, team members, catalog, parties, sales/purchases, payments, activity logs and expenses). It does not describe all tables required by later source features. Root-level `migrate_phase*.cjs` scripts add or extend later capabilities, including sync metadata, reminders/notifications, invoice customization, expenses/GST support, quotations/returns and backup settings. There is overlap: for example, expense DDL appears in the base schema and in phase migrations, while later migrations add indexes/columns or make the operation repeatable with `IF NOT EXISTS`.

The scripts are one-off, direct SQL migration tools, not an automatically loaded migration framework. They are not invoked by `npm run build` or `npm start`; running one is a separate database operation. The sequence's historical intent is suggested by their phase names, but the code does not provide a central migration ledger or runtime guarantee that every phase was applied.

### Other duplicate-looking items

* `src/config/index.ts` and `src/config/._index.ts`: real config source and AppleDouble metadata, respectively; only the former is imported.
* `src/routes/gst.routes.ts` is registered under both `/api/v1/reports/gst` and `/api/v1/gst`. Likewise, the same purchase, team and backup plugins are mounted at selected singular/plural or legacy prefixes; quotations are mounted as both `quotations` and `estimates`. These are URL aliases sharing one implementation, not separate controllers.
* `src/services/backup_cron.service.ts` and `src/controllers/backup.controller.ts` are related but not duplicate: the service performs scheduled/per-business backup work, while the controller exposes interactive list/create/download/restore/settings operations. The controller imports the service for its manual trigger.
* `src/services/pdf.service.ts` renders the PDF; `src/controllers/shares.controller.ts` loads invoice data and calls it, returning either a PDF or shareable/public invoice response. Keeping rendering separate allows the controller to reuse the PDF operation.
* `src/services/sms.service.ts` handles provider requests and OTP cache use; auth/team controllers call it. `src/redis/client.ts` is the cache abstraction used by that service and auth, not another SMS implementation.
* `src/db/schema.sql_2026-12-05_14_15_37.zip` and `dist.bak_*` are dated/archive or generated artifacts, not the live TypeScript source. They are excluded from the architecture description. `dist/` is generated by the build and excluded by `.gitignore`.
* `.htaccess.passenger.bak` is a backup copy of the active Passenger configuration. `._*` files are metadata copies, as above.

### Source files with no current call site

`src/diagnostics/boot-log.ts` exports a diagnostic file writer, but `writeDiagnostic` has no import/call site in current `src/`. Similarly, the build helper `scripts/write-build-info.cjs` creates `dist/build-info.json`, but the current `src/controllers/system.controller.ts` does not read that file or include a build ID in its health response. `DEPLOY-FIX.md` describes diagnostic/build-ID behavior that is not present in the current source wiring. These files may be intended for a different/deployment build state; their purpose in this checked-in source version is not fully wired, so they are not described as active runtime behavior.

## 5. Configuration, build, and deployment

| File | What it controls |
| --- | --- |
| `package.json` | Package identity, runtime/development dependencies and the three npm commands: `dev`, `build`, `start`. `main` points to `dist/server.js`. There is no `test`, lint, format, or migration script in the npm scripts. |
| `package-lock.json` | npm's resolved dependency graph for repeatable installs. |
| `tsconfig.json` | Compiles `src/**/*` using strict TypeScript, ES2022 target and NodeNext module/resolution rules into `dist/`, with `src` as `rootDir`. It excludes `src/controllers/gstin.controller.ts`. The compiler does not compile root migration scripts or `scripts/*.cjs`. |
| `.env` | Local runtime settings/secrets. It is ignored by `.gitignore`; values should not be copied into documentation or committed. |
| `.gitignore` | Excludes `node_modules/`, `dist/`, `.env`, logs and an APK artifact. It does not exclude the `._*` sidecars visible in this checkout. |
| `.htaccess` | CloudLinux Passenger hosting configuration: application root, Node executable, app type and `dist/server.js` startup file; also maps HTTP 503 to `error_pages/503.html`. |
| `.htaccess.passenger.bak` | Backup of the hosting configuration, not an additional runtime config. |
| `scripts/write-build-info.cjs` | Runs after `tsc` in the build command, hashes emitted JS and writes `dist/build-info.json`. Its comment describes a health endpoint use, but current source does not consume that file. |
| `scripts/verify_live.cjs` | Manual live HTTP smoke test for health and OTP/login behavior. It is not a unit-test runner and is not exposed as an npm script. It can contact a real deployment and has an optional real-phone flow, so it is not an offline build check. |
| `DEPLOY-FIX.md` | Operational deployment/database runbook. It describes particular previous deployment procedures and should be checked against current source where it discusses diagnostics or runtime build metadata. |
| `error_pages/503.html` | Static error page selected by `.htaccess` for hosting-level 503 responses. |
| `tmp/restart.txt` | Empty Passenger restart trigger; touching it requests a process restart on that host. |

There is no Dockerfile/Compose configuration, bundler config, lint/format config, or unit/integration test framework configuration in the repository. The build is `tsc` followed by a Node script; `start` runs the emitted entry point. Development uses `ts-node-dev` to restart on source changes.

### Environment configuration

`src/config/index.ts` loads dotenv and exports one `config` object. It groups listener values, JWT/refresh-token settings, SMS provider settings, Redis connection settings and PostgreSQL connection settings. Google authentication settings are read directly by `auth.controller.ts`; SMTP settings are read by `mail.service.ts`; GST lookup credentials are read by the GST controller. Thus `config/index.ts` is the main shared configuration, but not every integration routes through it.

Relevant environment-variable *names* found in this project include `PORT`, `HOST`, `NODE_ENV`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `REFRESH_TOKEN_SECRET`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `TWO_FACTOR_API_KEY`, `FAST2SMS_API_KEY`, `FAST2SMS_PHONE_NUMBER_ID`, `FAST2SMS_TEAM_MESSAGE_ID`, Google client settings, `GSTIN_API_KEY`, and `SMTP_*`. The actual `.env` values are intentionally not reproduced here.

One configuration inconsistency is visible in the source: `src/db/connection.ts` uses the `pg` PostgreSQL driver and `schema.sql` is PostgreSQL DDL, but `src/config/index.ts` defaults `DB_PORT` to `3306`. Some standalone migration/diagnostic scripts use a different default. Set the intended deployment value explicitly rather than infer the database port from a fallback.

Some configuration modules also define non-empty source-code defaults for provider credentials/secrets. The environment overrides them, but the defaults should not be treated as production secret management. Separately, a few older root-level diagnostic and migration scripts contain database connection details directly in source; their values are omitted here. `run_migration.js` is the contrasting helper: it loads `.env` and checks required database variables before connecting.

## 6. Database and migration model

`src/db/connection.ts` lazily creates one process-wide `pg.Pool` and exports `getDbPool()` plus a startup connectivity probe. Controllers and middleware reuse this pool rather than opening a connection per request. `src/db/schema.sql` is the base DDL and uses PostgreSQL features such as UUIDs, `JSONB`, `TIMESTAMPTZ`, indexes and foreign keys. Tenant ownership is represented by `business_id` references and repeated tenant-scoped indexes.

Controllers issue SQL directly (typically with PostgreSQL `$1` placeholders). There is no ORM or dedicated repository layer to map between records and domain entities. This keeps query logic near the feature handlers, but means table/column changes need coordination among DDL/migration scripts and the SQL in controllers/services.

The root-level database scripts fall into two groups:

* `migrate_phase5.cjs` through `migrate_phase12.cjs`, plus `migrate_purchase_extras.cjs` and `migrate_signup_event_id.cjs`, apply feature or compatibility DDL. Examples include role/team/activity schema, sync columns, invoice/business settings, reminders, expense/GST columns, quotation/return tables, backups and later order/user fields. Their `IF NOT EXISTS` clauses and some transaction wrappers make parts rerunnable, but they are still manually executed scripts rather than a managed migration system.
* `audit_db.cjs`, `check_cols.cjs`, `check_tables.cjs` and `diag_db.cjs` inspect database tables/columns/connection state. They are operational diagnostics, not imported by the application. Review their connection configuration before reuse.
* `run_migration.js` performs a data backfill for party/item numbering after confirming the necessary DB variables. It changes database data and should be understood as a one-off maintenance task, not part of application startup.

`team.controller.ts` also has an `ensureTeamPresenceSchema()` helper that is called from team/auth flows. This is an example of schema compatibility DDL being performed at runtime; it is distinct from the root migration scripts and does not imply that all schema migrations run automatically.

## 7. Shared services and architectural decisions

### Explicit Fastify plugin composition

`server.ts` registers every route plugin with `fastify.register(plugin, { prefix })`; it does not scan directories. This makes route activation and aliases auditable, and plugin encapsulation lets a route module register hooks scoped to its routes. A different auto-discovery scheme would reduce the central list but make runtime route wiring less explicit.

### Feature-oriented routes/controllers, shared infrastructure

Files are grouped by feature (`sales`, `parties`, `items`, `team`, etc.) rather than by individual endpoint. The matching route/controller names let readers move from URL/policy to handler and then query logic. Shared concerns are extracted only where multiple domains need them, such as tenant authorization, database pooling, cache access and PDF/SMS/mail integration. There is no central abstraction for all business logic, so a change that spans domains often requires tracing multiple controllers.

### Layered tenant authorization (JWT plus business permissions)

The route plugins generally perform JWT verification, then call `verifyBusinessAccess` for a selected business and permission. Owner status and team-role flags produce a `BusinessAccessContext`; route handlers can use that result rather than reimplementing membership checks. This separates identity verification from tenant authorization and feature-specific access. It is not a single universal hook: route modules choose different permissions and some handlers have per-route checks.

### Shared pool and fallback cache

The PostgreSQL pool is a lazy singleton in `db/connection.ts`; the Redis client is initialized in `redis/client.ts`. Redis cache operations fall back to a process-local map when Redis is unavailable. `sms.service.ts` uses the cache for OTP and attempt data. The in-memory fallback preserves behavior in a single process without Redis, but it is not shared across multiple server processes; process-local `rate_limit.middleware.ts` buckets have the same per-process characteristic.

### Separate external-I/O helpers

* `sms.service.ts` owns OTP/SMS and WhatsApp vendor interaction and delegates OTP storage to Redis/cache.
* `mail.service.ts` implements SMTP/MIME communication using Node networking modules rather than an npm mailer dependency; `forms.controller.ts` uses it for the public contact/careers routes.
* `pdf.service.ts` turns invoice data into a PDF using PDFKit and QRCode; `shares.controller.ts` loads invoice/business data and calls the renderer.
* `backup_cron.service.ts` queries tenant data, writes a JSON backup into PostgreSQL backup tables, prunes old automated records, and has an interval scheduler. `server.ts` starts that scheduler after the listener is ready.

These service boundaries isolate vendor/protocol and rendering details from the routes. Feature/business orchestration still resides in controllers.

### Shared data normalization

`common.utils.ts` provides date and UUID helpers used by sales, purchase, sync, items, parties and payments controllers. For example, deterministic UUID normalization is reused where client-provided identifiers need to fit PostgreSQL UUID columns. These helpers are project-specific policy, not TypeScript or Fastify conventions.

### Compatibility and legacy support

`server.ts` mounts selected plugins more than once for alternate paths (for example singular/plural purchase or backup prefixes and estimates/quotations). Some feature routes expose both PUT/PATCH or old/new status paths as well. This preserves client compatibility while sharing one implementation; it also means a route change may affect multiple public URLs.

## 8. Naming and architecture questions: quick answers

* **Why `index.ts`?** In this repository it is the explicit entry module for `src/config/`; consumers name it in imports. It is not a universal “all files here” barrel.
* **Why `._index.ts`?** It is an AppleDouble metadata file, not TypeScript source and not an alternate index module.
* **Why `_` or `._` prefixes?** There is no project convention using a plain leading underscore for source. The observed `._*` files are filesystem metadata sidecars.
* **Where are types, constants and schemas?** Types/interfaces and constants are mostly declared alongside the functions that use them. Database structure lives in `src/db/schema.sql` and SQL migration scripts. There is no separate API schema/type directory in the checked-in tree.
* **Where is business logic?** Primarily in `src/controllers/` alongside direct SQL. `src/services/` covers a smaller set of reusable integrations/background work.
* **What is the authoritative runtime entry point?** Source development starts at `src/server.ts`; production hosting is configured to start `dist/server.js` after `npm run build`.
* **What is unclear or potentially stale?** The excluded `gstin.controller.ts`, unreferenced `diagnostics/boot-log.ts`, and build-info/diagnostic claims in `DEPLOY-FIX.md` do not line up with the current source imports and health handler. The repository does not establish whether these are abandoned work or meant for a different deployment bundle.
