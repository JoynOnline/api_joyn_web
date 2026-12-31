/**
 * Asynchronous delivery of analytics_event_outbox rows to GA4 (Measurement Protocol).
 *
 * - Rows are claimed with FOR UPDATE SKIP LOCKED plus a short lease, so several server
 *   instances never send the same row at the same time.
 * - Delivery is at-least-once: if the process stops after GA4 accepted an event but before
 *   the row is marked "sent", the event may be sent again after the lease expires.
 *   GA4 Measurement Protocol has no idempotency key, so this is the honest guarantee.
 * - 2xx: sent. 429 / 5xx / network error: retried with backoff. Other 4xx: failed (no retry).
 * - Errors are logged with an error code only. The collect URL contains the API secret,
 *   and axios error messages include the URL, so messages are never logged.
 */
import type pg from 'pg';
import axios from 'axios';
import type { Platform } from '../utils/attribution.utils.js';
import {
  buildCollectUrl,
  buildMeasurementProtocolBody,
  enabledPlatforms,
  type ClientIdentity,
  type Ga4Config,
} from './analytics.service.js';

/**
 * A claimed row is invisible to other dispatchers until its lease expires. The lease must
 * be longer than a worst-case batch (BATCH_SIZE requests, each up to REQUEST_TIMEOUT_MS);
 * see the invariant test in tests/analytics/analytics.test.cjs.
 */
export const LEASE_SECONDS = 600;
export const MAX_ATTEMPTS = 8;
export const BATCH_SIZE = 50;
export const REQUEST_TIMEOUT_MS = 5000;
const TIMESTAMP_WINDOW_MS = 72 * 60 * 60 * 1000;

/** An event whose device identity is missing stays pending this long, then is skipped. */
export const IDENTITY_PENDING_MS = 72 * 60 * 60 * 1000;
/** How often a row waiting for its identity is checked again. */
export const IDENTITY_RETRY_SECONDS = 600;

/** sent and skipped rows older than this are deleted. Pending and failed rows are never deleted. */
export const RETENTION_DAYS = 90;
export const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

export type PostFn = (url: string, body: unknown) => Promise<{ status: number }>;

export const defaultPost: PostFn = (url, body) =>
  axios.post(url, body, { timeout: REQUEST_TIMEOUT_MS, validateStatus: () => true });

/** Backoff in minutes: 2, 4, 8, ... capped at 6 hours. */
export function retryDelaySeconds(attempt: number): number {
  const minutes = Math.min(2 ** Math.max(attempt, 1), 360);
  return minutes * 60;
}

export interface DispatchStats {
  claimed: number;
  sent: number;
  retried: number;
  /** Waiting for a device identity; still pending, checked again later. */
  deferred: number;
  failed: number;
  skipped: number;
}

interface ClaimedRow {
  id: string;
  event_name: string;
  user_id: string | null;
  platform: Platform;
  params: Record<string, string | number>;
  created_at: Date | string;
  attempts: number;
}

export async function claimDueEvents(pool: pg.Pool, platforms: Platform[]): Promise<ClaimedRow[]> {
  const res = await pool.query<ClaimedRow>(
    `WITH due AS (
       SELECT id FROM analytics_event_outbox
       WHERE status = 'pending' AND next_attempt_at <= now() AND platform = ANY($1::text[])
       ORDER BY id
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     UPDATE analytics_event_outbox o
     SET attempts = o.attempts + 1,
         next_attempt_at = now() + make_interval(secs => $3::double precision)
     FROM due
     WHERE o.id = due.id
     RETURNING o.id, o.event_name, o.user_id, o.platform, o.params, o.created_at, o.attempts`,
    [platforms, BATCH_SIZE, LEASE_SECONDS]
  );
  return res.rows;
}

async function loadIdentity(pool: pg.Pool, userId: string, platform: Platform): Promise<ClientIdentity | null> {
  const res = await pool.query<ClientIdentity>(
    `SELECT client_id, session_id, app_instance_id
       FROM analytics_client_identities
      WHERE user_id = $1 AND platform = $2`,
    [userId, platform]
  );
  return res.rows[0] ?? null;
}

async function markSent(pool: pg.Pool, id: string): Promise<void> {
  await pool.query(
    `UPDATE analytics_event_outbox SET status = 'sent', sent_at = now(), last_error = NULL WHERE id = $1`,
    [id]
  );
}

async function markTerminal(pool: pg.Pool, id: string, status: 'failed' | 'skipped', reason: string): Promise<void> {
  await pool.query(
    `UPDATE analytics_event_outbox SET status = $2, last_error = $3 WHERE id = $1`,
    [id, status, reason]
  );
}

async function scheduleRetry(pool: pg.Pool, id: string, attempt: number, reason: string): Promise<void> {
  await pool.query(
    `UPDATE analytics_event_outbox
        SET next_attempt_at = now() + make_interval(secs => $2::double precision),
            last_error = $3
      WHERE id = $1`,
    [id, retryDelaySeconds(attempt), reason]
  );
}

/** Timestamp (microseconds) of the original event, only when GA4 accepts back-dated hits. */
export function timestampMicrosFor(createdAt: Date | string, nowMs: number): number | undefined {
  const createdMs = new Date(createdAt).getTime();
  if (!Number.isFinite(createdMs)) return undefined;
  const age = nowMs - createdMs;
  return age >= 0 && age <= TIMESTAMP_WINDOW_MS ? createdMs * 1000 : undefined;
}

export async function dispatchDueAnalyticsEvents(
  pool: pg.Pool,
  cfg: Ga4Config,
  post: PostFn = defaultPost,
  nowMs: number = Date.now()
): Promise<DispatchStats> {
  const stats: DispatchStats = { claimed: 0, sent: 0, retried: 0, deferred: 0, failed: 0, skipped: 0 };
  const platforms = enabledPlatforms(cfg);
  if (platforms.length === 0) return stats;

  const rows = await claimDueEvents(pool, platforms);
  stats.claimed = rows.length;

  for (const row of rows) {
    const identity = row.user_id ? await loadIdentity(pool, row.user_id, row.platform) : null;
    if (!identity) {
      // The identity may still arrive (next login). Wait up to IDENTITY_PENDING_MS from the
      // event time, then give up with a clear reason. The count is not limited by attempts,
      // so the window is the only bound on retries.
      if (identityWindowOpen(row.created_at, nowMs)) {
        await deferForIdentity(pool, row.id);
        stats.deferred++;
      } else {
        await markTerminal(pool, row.id, 'skipped', 'identity_expired_72h');
        stats.skipped++;
      }
      continue;
    }

    const body = buildMeasurementProtocolBody({
      name: row.event_name,
      params: row.params,
      userId: row.user_id,
      platform: row.platform,
      identity,
      timestampMicros: timestampMicrosFor(row.created_at, nowMs),
    });
    const url = buildCollectUrl(row.platform, cfg);
    if (!body || !url) {
      await markTerminal(pool, row.id, 'skipped', 'identity_platform_mismatch');
      stats.skipped++;
      continue;
    }

    try {
      const res = await post(url, body);
      if (res.status >= 200 && res.status < 300) {
        await markSent(pool, row.id);
        stats.sent++;
      } else if (res.status === 429 || res.status >= 500) {
        await handleRetry(pool, row, `http_${res.status}`, stats);
      } else {
        await markTerminal(pool, row.id, 'failed', `http_${res.status}`);
        stats.failed++;
      }
    } catch (err) {
      const code = (err as { code?: string })?.code ?? 'unknown';
      await handleRetry(pool, row, `network_${code}`, stats);
    }
  }
  return stats;
}

/** True while the event is younger than the identity window (a missing identity may still arrive). */
export function identityWindowOpen(createdAt: Date | string, nowMs: number): boolean {
  const createdMs = new Date(createdAt).getTime();
  if (!Number.isFinite(createdMs)) return false;
  return nowMs - createdMs <= IDENTITY_PENDING_MS;
}

/** Keeps the row pending and checks again later. Only touches rows still pending. */
async function deferForIdentity(pool: pg.Pool, id: string): Promise<void> {
  await pool.query(
    `UPDATE analytics_event_outbox
        SET next_attempt_at = now() + make_interval(secs => $2::double precision),
            last_error = $3
      WHERE id = $1 AND status = 'pending'`,
    [id, IDENTITY_RETRY_SECONDS, 'identity_missing']
  );
}

/**
 * Deletes sent and skipped rows older than the retention period. Pending and failed rows are
 * never selected: pending rows are still due, and failed rows are kept for investigation.
 * Returns the number of deleted rows (logged as a count, never as event contents).
 */
export async function cleanupAnalyticsOutbox(
  pool: pg.Pool,
  retentionDays: number = RETENTION_DAYS,
  batchSize = 1000
): Promise<number> {
  const res = await pool.query(
    `DELETE FROM analytics_event_outbox
      WHERE id IN (
        SELECT id FROM analytics_event_outbox
         WHERE status IN ('sent', 'skipped')
           AND COALESCE(sent_at, created_at) < now() - make_interval(days => $1::int)
         ORDER BY id
         LIMIT $2
      )`,
    [retentionDays, batchSize]
  );
  return res.rowCount ?? 0;
}

async function handleRetry(pool: pg.Pool, row: ClaimedRow, reason: string, stats: DispatchStats): Promise<void> {
  if (row.attempts >= MAX_ATTEMPTS) {
    await markTerminal(pool, row.id, 'failed', `${reason}_max_attempts`);
    stats.failed++;
  } else {
    await scheduleRetry(pool, row.id, row.attempts, reason);
    stats.retried++;
  }
}

/**
 * Starts the periodic worker. Returns null (and does nothing) when no GA4 stream is
 * configured. Events are still recorded in the outbox and sent once configuration exists.
 */
export function startAnalyticsDispatcher(
  pool: pg.Pool,
  cfg: Ga4Config,
  intervalMs = 30_000
): NodeJS.Timeout | null {
  const platforms = enabledPlatforms(cfg);
  if (platforms.length === 0) {
    console.log('[analytics] dispatcher not started: no GA4 stream configured');
    return null;
  }
  console.log(`[analytics] dispatcher started for: ${platforms.join(', ')}`);

  let running = false;
  let lastCleanupMs = 0;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const s = await dispatchDueAnalyticsEvents(pool, cfg);
      if (s.claimed > 0) {
        console.log(`[analytics] batch claimed=${s.claimed} sent=${s.sent} retried=${s.retried} deferred=${s.deferred} failed=${s.failed} skipped=${s.skipped}`);
      }
      if (Date.now() - lastCleanupMs >= CLEANUP_INTERVAL_MS) {
        lastCleanupMs = Date.now();
        const removed = await cleanupAnalyticsOutbox(pool);
        if (removed > 0) {
          console.log(`[analytics] retention removed ${removed} sent/skipped rows older than ${RETENTION_DAYS} days`);
        }
      }
    } catch (err) {
      console.warn(`[analytics] dispatch cycle failed code=${(err as { code?: string })?.code ?? 'unknown'}`);
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return timer;
}
