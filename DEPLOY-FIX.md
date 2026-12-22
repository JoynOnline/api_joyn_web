# JOYN API: database fix, deployment runbook

Build: `20261205T1053-ec7016999f` (also in `dist/build-info.json`)

App root (from `.htaccess`): `/var/www/569a273d-2a91-4b42-9e8e-3291f181463f/api.joynonline.in`

Every command below runs from that folder in the MilesWeb terminal, unless a step says otherwise.

```bash
cd /var/www/569a273d-2a91-4b42-9e8e-3291f181463f/api.joynonline.in
pwd -P      # must print exactly the PassengerAppRoot path above
```

---

## 0. Optional, before deploying: read the real error that is already on disk

The temporary diagnostic you patched into `dist/controllers/system.controller.js` writes one line to
`tmp/db_error.txt` every time the live process fails a health check. The live process started at about
16:02 IST, after all your edits. I requested `/api/v1/health` at 16:16 IST, so that line should exist.

File Manager → `api.joynonline.in/tmp/db_error.txt` (or `tail -n 3 tmp/db_error.txt`)

* `port=3306 ... DB_HOST_env=UNSET` means `.env` is not reaching the Passenger process.
* `host=10.169.0.20 port=5432` plus an error message means `.env` loads, and the message names the real
  problem (see the table in section 6).
* If the file does not exist, Passenger is not running the files in this folder. Compare `pwd -P` with
  `PassengerAppRoot` and check the app root configured in the MilesWeb Node.js panel.

The new build reports the same information permanently, so you can skip this step.

---

## 1. Back up the current backend (needed for rollback)

```bash
tar czf ../api_backup_$(date +%Y%m%d_%H%M).tgz --exclude=./node_modules .
ls -l ../api_backup_*.tgz
```

## 2. Upload and extract

1. MilesWeb File Manager → open `api.joynonline.in` → Upload → `joyn-api-fix-20261205T1053-ec7016999f.zip`.
2. Terminal:

```bash
unzip -o joyn-api-fix-20261205T1053-ec7016999f.zip
rm -f dist/config/index.js.bak dist/controllers/system.controller.js.bak patch_diag.cjs
rm -f joyn-api-fix-20261205T1053-ec7016999f.zip
cat dist/build-info.json          # note the buildId
```

The zip overwrites only the files listed in section 8. `node_modules`, `.env` and the database are not touched.
You do not need `npm install`, because no dependency changed.

## 3. Add two lines to `.env`

File Manager → `api.joynonline.in/.env` → Edit, and append:

```
GSTIN_API_KEY=<the gak_... value from your backup's dist/controllers/gst.controller.js, line 823>
DIAG_TOKEN=<paste the output of: openssl rand -hex 24>
```

Then run `chmod 600 .env`.

* `GSTIN_API_KEY` was hard-coded before. Without it, GSTIN lookup falls back to the local database only.
* `DIAG_TOKEN` enables the protected diagnostics endpoint. Without it, that endpoint returns 404.

## 4. Pre-flight check (terminal only; Passenger is not involved yet)

```bash
NODE_ENV=production node -e "require('./dist/config/index.js'); console.log('CONFIG OK')"
node -e "require('./dist/db/connection.js').testDbConnection().then(ok=>{console.log('DB:',ok);process.exit(ok?0:1)})"
tail -n 4 logs/joyn-boot.log
```

A passing pre-flight does **not** prove Passenger works. Steps 5 and 6 test Passenger.

## 5. Restart Passenger and make sure the old process is gone

```bash
mkdir -p tmp && touch tmp/restart.txt
ps -u "$(whoami)" -o pid,etime,args | grep -iE "[p]assenger|[s]erver\.js"
```

If an app process is still listed with a long `etime`, stop it with `kill <pid>`. Passenger starts a new
one on the next request. The MilesWeb panel's Node.js app **Restart** button does the same thing.

## 6. Verify through Passenger

### 6a. Browser

`https://api.joynonline.in/api/v1/health`

Expected:

* `"status": "HEALTHY"` and `database.status` is `"CONNECTED"`.
* `runtime.buildId` equals the buildId from step 2. **If the `runtime` block is missing, the old code is
  still running.** Repeat step 5.
* `runtime.underPassenger: true` and `runtime.envFile: "loaded"`.

If the response says `DEGRADED`, `database.errorCode` tells you why:

| errorCode | Meaning | Fix |
|---|---|---|
| `28P01` | password rejected | The process sees a different password. Check `boot.envFile.conflictingKeys` in diagnostics (6b). |
| `28000` (no pg_hba.conf entry) | the DB server does not accept connections from the web server's IP | Hosting side: ask MilesWeb to allow the web/Passenger node to reach 10.169.0.20:5432 for user joynonli1_joynuser. |
| `ETIMEDOUT` / `EHOSTUNREACH` / `ENETUNREACH` | there is no network route from the Passenger node to 10.169.0.20 | Same ticket as above. |
| `ECONNREFUSED` | nothing is listening at host:port | Check DB_HOST and DB_PORT in diagnostics. |
| `3D000` | the database name does not exist | DB_NAME |
| `53300` | too many connections | Lower `DB_POOL_MAX` in `.env` (default 10). |
| SSL-related message | a `PGSSLMODE` variable is set | See `boot.pgEnvNames` in diagnostics. |

If the production configuration is missing, the app now refuses to start. Passenger then shows an error
page, and `logs/joyn-boot.log` names the missing keys and the `.env` path/status (`missing` or
`unreadable` plus the errno).

### 6b. Full diagnostics of the live Passenger process

```bash
curl -s -H "x-diag-token: $(grep '^DIAG_TOKEN=' .env | cut -d= -f2)" \
  https://api.joynonline.in/api/v1/system/diagnostics
```

This returns pid, Node version and path, cwd, app root, `.env` path/status, conflicting keys, which
required variables are present and where each came from (file or process), effective DB
host/port/name/user, the last PostgreSQL error code and message, and pool counts.
No password, secret, API key, OTP or phone number appears in it.

### 6c. Automated live test (OTP + new/existing user)

```bash
node scripts/verify_live.cjs https://api.joynonline.in
```

This uses only the Google Play review test account (8287438369 / 1234). It checks:

* health
* that the OTP store is shared if more than one Passenger process serves requests
* send-otp
* verify-otp twice, expecting the same user id, `is_new_user=false` and `event_id=null` on the second login
* that the old universal `1234` code is rejected for other numbers

New-user check: use a SIM you own that has **never** logged in to JOYN. You will be prompted for two SMS OTPs.

```bash
node scripts/verify_live.cjs https://api.joynonline.in --new-phone 9XXXXXXXXX
```

The first login must return `is_new_user: true` and a UUID `event_id`. The second must return
`is_new_user: false`, `event_id: null` and the same user id.

### 6d. Optional: confirm from the database side

Each API process connects with `application_name = joyn-api:<pid>`:

```bash
node -e "require('dotenv').config();const{Pool}=require('pg');const p=new Pool({host:process.env.DB_HOST,port:+process.env.DB_PORT,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME,max:1});p.query(\"select application_name,state,backend_start from pg_stat_activity where application_name like 'joyn-api%'\").then(r=>{console.table(r.rows);return p.end()})"
```

### 6e. Existing data unchanged (read-only counts; run before and after deploying, then compare)

```bash
node -e "require('dotenv').config();const{Pool}=require('pg');const p=new Pool({host:process.env.DB_HOST,port:+process.env.DB_PORT,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:process.env.DB_NAME,max:1});p.query(\"select (select count(*) from users) users,(select count(*) from business_profile) businesses,(select count(*) from items) items,(select count(*) from parties) parties,(select count(*) from sales_orders) sales,(select count(*) from purchase_orders) purchases\").then(r=>{console.table(r.rows);return p.end()})"
```

The only expected difference is +1 user (and +1 business) for a `--new-phone` signup, or for the Play test
account if it had never logged in before.

---

## 7. Rollback

```bash
cd /var/www/569a273d-2a91-4b42-9e8e-3291f181463f/api.joynonline.in
tar xzf ../api_backup_YYYYMMDD_HHMM.tgz      # restores every original file
touch tmp/restart.txt
```

New files left behind (`dist/diagnostics/`, `dist/build-info.json`, `scripts/`, `logs/`) are not referenced
by the old code and are harmless. No database change needs undoing.

To restore only the old development OTP shortcuts (not recommended), add `OTP_DEV_BYPASS=true` to `.env`
and restart.

## 8. Files in this bundle

* `dist/` (complete fresh build): `config/index.js`, `db/connection.js`, `diagnostics/boot-log.js` (new),
  `controllers/system.controller.js`, `controllers/auth.controller.js`, `controllers/gst.controller.js`,
  `services/sms.service.js`, `redis/client.js`, `server.js`, `build-info.json` (new). All other compiled
  files are byte-identical to what is deployed.
* `src/` sources of the above.
* `scripts/write-build-info.cjs` (new) and `scripts/verify_live.cjs` (new).
* `package.json`: the build script now stamps `build-info.json`.
* `tsconfig.json`: excludes the stray, non-compiling `src/controllers/gstin.controller.ts`.
* `run_migration.js`: hard-coded DB credentials removed; now reads `.env`.
