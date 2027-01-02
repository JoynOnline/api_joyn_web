/**
 * Server-side GA4 analytics (Measurement Protocol) for post-signup business events.
 *
 * Design:
 * - Events are written to `analytics_event_outbox` in the SAME database transaction as the
 *   business write that caused them (see withAnalyticsTransaction). If the business write
 *   rolls back, the event rolls back with it.
 * - Each event has a unique `event_key`. Milestones are keyed per business, so a
 *   milestone can be recorded at most once per business, even under concurrent requests
 *   or repeated sync pushes. Usage events are keyed by the record id.
 * - Delivery happens asynchronously in analytics.dispatcher.ts (at-least-once).
 * - Analytics failures never throw into business code: they are logged with an error
 *   code only (never payloads, phone numbers or secrets).
 */
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import { sanitizePlatform, type Platform } from '../utils/attribution.utils.js';

export const ANALYTICS_EVENTS = {
  BUSINESS_SETUP_COMPLETE: 'business_setup_complete',
  FIRST_ITEM_ADDED: 'first_item_added',
  FIRST_PARTY_ADDED: 'first_party_added',
  FIRST_INVOICE_CREATED: 'first_invoice_created',
  FIRST_PURCHASE_CREATED: 'first_purchase_created',
  FIRST_PAYMENT_RECORDED: 'first_payment_recorded',
  INVOICE_CREATED: 'invoice_created',
  PAYMENT_RECORDED: 'payment_recorded',
  ITEM_ADDED: 'item_added',
  PARTY_ADDED: 'party_added',
  PURCHASE_CREATED: 'purchase_created',
} as const;

export type AnalyticsEventName = (typeof ANALYTICS_EVENTS)[keyof typeof ANALYTICS_EVENTS];

const MILESTONE_EVENTS: ReadonlySet<string> = new Set<string>([
  ANALYTICS_EVENTS.BUSINESS_SETUP_COMPLETE,
  ANALYTICS_EVENTS.FIRST_ITEM_ADDED,
  ANALYTICS_EVENTS.FIRST_PARTY_ADDED,
  ANALYTICS_EVENTS.FIRST_INVOICE_CREATED,
  ANALYTICS_EVENTS.FIRST_PURCHASE_CREATED,
  ANALYTICS_EVENTS.FIRST_PAYMENT_RECORDED,
]);

export function isMilestoneEvent(name: string): boolean {
  return MILESTONE_EVENTS.has(name);
}

/** Milestones: one per business. Usage events: one per record. */
export function buildEventKey(name: AnalyticsEventName, businessId: string, recordId: string): string {
  return isMilestoneEvent(name) ? `milestone:${name}:${businessId}` : `${name}:${recordId}`;
}

export interface AnalyticsEventInput {
  name: AnalyticsEventName;
  businessId: string;
  /** Id of the record that caused the event (for milestones, the same as the business id is fine). */
  recordId: string;
  /** Authenticated database user id (never phone or email). */
  userId: string | null;
  /** Device platform of the request, or null when the request did not identify one. */
  platform: Platform | null;
  /** Event parameters from the document. `platform` is added at dispatch time. */
  params: Record<string, string | number>;
}

/** Reads the device platform the client declared on the request (X-Client-Platform). */
export function getRequestPlatform(req: FastifyRequest): Platform | null {
  return sanitizePlatform(req.headers['x-client-platform']);
}

// ---------------------------------------------------------------------------
// Pure parameter helpers (documented values only)
// ---------------------------------------------------------------------------

export function paymentDirection(isPaymentOut: unknown): 'in' | 'out' {
  return isPaymentOut === true || isPaymentOut === 1 || isPaymentOut === '1' ? 'out' : 'in';
}

const PAYMENT_MODES = new Set(['cash', 'upi', 'bank']);

export function paymentMode(paymentType: unknown): 'cash' | 'upi' | 'bank' | 'other' {
  const v = typeof paymentType === 'string' ? paymentType.trim().toLowerCase() : '';
  return PAYMENT_MODES.has(v) ? (v as 'cash' | 'upi' | 'bank') : 'other';
}

/** `gst`: 'yes' when any line item has a positive tax rate. */
export function gstFlag(items: unknown): 'yes' | 'no' {
  let list: unknown[] = [];
  if (Array.isArray(items)) {
    list = items;
  } else if (typeof items === 'string') {
    try {
      const parsed = JSON.parse(items);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const hasTax = list.some((it) => {
    if (!it || typeof it !== 'object') return false;
    const row = it as Record<string, unknown>;
    const rate = Number(row.taxRatePercent ?? row.taxRate ?? row.tax_rate_percent ?? 0);
    return Number.isFinite(rate) && rate > 0;
  });
  return hasTax ? 'yes' : 'no';
}

export function moneyValue(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

export function clipParam(v: unknown, max = 60): string {
  return String(v ?? '').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Recording inside a business transaction
// ---------------------------------------------------------------------------

type QueryClient = Pick<pg.PoolClient, 'query'>;

function logAnalyticsFailure(op: string, name: string, err: unknown): void {
  // Only the error code: messages can echo values, and secrets never belong in logs.
  const code = (err as { code?: string })?.code ?? 'unknown';
  console.warn(`[analytics] ${op} failed event=${name} code=${code}`);
}

/**
 * Writes one outbox row. Runs inside a SAVEPOINT so that a failure here cannot abort the
 * surrounding business transaction. Duplicate keys are ignored (idempotent).
 */
export async function recordAnalyticsEvent(client: QueryClient, input: AnalyticsEventInput): Promise<void> {
  try {
    const key = buildEventKey(input.name, input.businessId, input.recordId);
    const status = input.platform ? 'pending' : 'skipped';
    const lastError = input.platform ? null : 'platform_unknown';
    await client.query('SAVEPOINT analytics_event');
    await client.query(
      `INSERT INTO analytics_event_outbox
         (event_key, event_name, business_id, user_id, platform, params, status, last_error)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       ON CONFLICT (event_key) DO NOTHING`,
      [key, input.name, input.businessId, input.userId, input.platform, JSON.stringify(input.params), status, lastError]
    );
    await client.query('RELEASE SAVEPOINT analytics_event');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT analytics_event').catch(() => {});
    logAnalyticsFailure('record', input.name, err);
  }
}

/**
 * Runs a database write and its analytics events in one transaction.
 * Business errors are rethrown unchanged, so API responses are not affected.
 */
export async function withAnalyticsTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
  events: (result: T) => AnalyticsEventInput[]
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    // Analytics must never break a successful business write. If building the events
    // throws, the business write still commits; only the error code is logged.
    let inputs: AnalyticsEventInput[] = [];
    try {
      inputs = events(result);
    } catch (err) {
      logAnalyticsFailure('build', 'unknown', err);
    }
    for (const input of inputs) {
      await recordAnalyticsEvent(client, input);
    }
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Device identifiers (stored per user and platform, refreshed on every login)
// ---------------------------------------------------------------------------

export interface ClientIdentity {
  client_id: string | null;
  session_id: string | null;
  app_instance_id: string | null;
}

const IDENTITY_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;

function cleanIdentityValue(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return IDENTITY_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * web: needs `client_id` (GA4 client id); `session_id` is optional.
 * android / ios: needs `app_instance_id` (Firebase app instance id).
 * Returns null when the required identifier is missing or malformed.
 */
export function sanitizeClientIdentity(platform: Platform, input: unknown): ClientIdentity | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const src = input as Record<string, unknown>;
  if (platform === 'web') {
    const clientId = cleanIdentityValue(src.client_id);
    if (!clientId) return null;
    return { client_id: clientId, session_id: cleanIdentityValue(src.session_id), app_instance_id: null };
  }
  const appInstanceId = cleanIdentityValue(src.app_instance_id);
  if (!appInstanceId) return null;
  return { client_id: null, session_id: null, app_instance_id: appInstanceId };
}

/**
 * Stores the identifiers for (user, platform). Every successful login replaces the
 * previous values for that platform. Never throws: login must not fail because of analytics.
 */
export async function saveAnalyticsIdentity(
  pool: pg.Pool,
  userId: string,
  platform: Platform | null,
  input: unknown
): Promise<boolean> {
  if (!platform) return false;
  const identity = sanitizeClientIdentity(platform, input);
  if (!identity) return false;
  try {
    await pool.query(
      `INSERT INTO analytics_client_identities
         (user_id, platform, client_id, session_id, app_instance_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (user_id, platform) DO UPDATE SET
         client_id = EXCLUDED.client_id,
         session_id = EXCLUDED.session_id,
         app_instance_id = EXCLUDED.app_instance_id,
         updated_at = now()`,
      [userId, platform, identity.client_id, identity.session_id, identity.app_instance_id]
    );
    return true;
  } catch (err) {
    const code = (err as { code?: string })?.code ?? 'unknown';
    console.warn(`[analytics] identity save failed platform=${platform} code=${code}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// GA4 configuration (environment only; no defaults, no secrets in code)
// ---------------------------------------------------------------------------

export interface WebStreamConfig {
  measurementId: string;
  apiSecret: string;
}

export interface AppStreamConfig {
  firebaseAppId: string;
  apiSecret: string;
}

export interface Ga4Config {
  web?: WebStreamConfig;
  android?: AppStreamConfig;
  ios?: AppStreamConfig;
}

/**
 * GA4_MEASUREMENT_ID + GA4_API_SECRET_WEB            -> web
 * GA4_FIREBASE_APP_ID_ANDROID + GA4_API_SECRET_ANDROID -> android
 * GA4_FIREBASE_APP_ID_IOS + GA4_API_SECRET_IOS         -> ios (optional, only once an iOS stream exists)
 * A platform is enabled only when both of its values are present.
 */
export function loadGa4Config(env: NodeJS.ProcessEnv = process.env): Ga4Config {
  const get = (key: string): string => (env[key] ?? '').trim();
  const cfg: Ga4Config = {};

  const measurementId = get('GA4_MEASUREMENT_ID');
  const webSecret = get('GA4_API_SECRET_WEB');
  if (measurementId && webSecret) cfg.web = { measurementId, apiSecret: webSecret };

  const androidAppId = get('GA4_FIREBASE_APP_ID_ANDROID');
  const androidSecret = get('GA4_API_SECRET_ANDROID');
  if (androidAppId && androidSecret) cfg.android = { firebaseAppId: androidAppId, apiSecret: androidSecret };

  // iOS stays disabled until the iOS app is approved: values alone are not enough.
  const iosEnabled = get('GA4_ENABLE_IOS').toLowerCase() === 'true';
  const iosAppId = get('GA4_FIREBASE_APP_ID_IOS');
  const iosSecret = get('GA4_API_SECRET_IOS');
  if (iosEnabled && iosAppId && iosSecret) cfg.ios = { firebaseAppId: iosAppId, apiSecret: iosSecret };

  return cfg;
}

export function enabledPlatforms(cfg: Ga4Config): Platform[] {
  const out: Platform[] = [];
  if (cfg.web) out.push('web');
  if (cfg.android) out.push('android');
  if (cfg.ios) out.push('ios');
  return out;
}

// ---------------------------------------------------------------------------
// Measurement Protocol payloads (pure)
// ---------------------------------------------------------------------------

export const MP_ENDPOINT = 'https://www.google-analytics.com/mp/collect';
export const MP_DEBUG_ENDPOINT = 'https://www.google-analytics.com/debug/mp/collect';
export const MP_ENGAGEMENT_MSEC = 100;

/**
 * Builds the collect URL. The URL contains the API secret, so it must never be logged.
 * `debug: true` uses the validation endpoint (returns validation messages, stores nothing).
 */
export function buildCollectUrl(platform: Platform, cfg: Ga4Config, debug = false): string | null {
  const base = debug ? MP_DEBUG_ENDPOINT : MP_ENDPOINT;
  if (platform === 'web' && cfg.web) {
    const q = new URLSearchParams({ measurement_id: cfg.web.measurementId, api_secret: cfg.web.apiSecret });
    return `${base}?${q.toString()}`;
  }
  if ((platform === 'android' && cfg.android) || (platform === 'ios' && cfg.ios)) {
    const stream = platform === 'android' ? cfg.android! : cfg.ios!;
    const q = new URLSearchParams({ firebase_app_id: stream.firebaseAppId, api_secret: stream.apiSecret });
    return `${base}?${q.toString()}`;
  }
  return null;
}

export interface MpBodyInput {
  name: string;
  params: Record<string, string | number>;
  userId: string | null;
  platform: Platform;
  identity: ClientIdentity;
  /** Original event time in microseconds, only when within GA4's accepted window. */
  timestampMicros?: number;
}

/**
 * Web:     { client_id, user_id, events[ params incl. session_id ] }
 * Android: { app_instance_id, user_id, events[...] }
 * Returns null when the identity does not match the platform.
 */
export function buildMeasurementProtocolBody(input: MpBodyInput): Record<string, unknown> | null {
  const eventParams: Record<string, string | number> = {
    ...input.params,
    platform: input.platform,
    engagement_time_msec: MP_ENGAGEMENT_MSEC,
  };

  let body: Record<string, unknown>;
  if (input.platform === 'web') {
    if (!input.identity.client_id) return null;
    if (input.identity.session_id) eventParams.session_id = input.identity.session_id;
    body = { client_id: input.identity.client_id };
  } else {
    if (!input.identity.app_instance_id) return null;
    body = { app_instance_id: input.identity.app_instance_id };
  }

  if (input.userId) body.user_id = input.userId;
  if (input.timestampMicros) body.timestamp_micros = input.timestampMicros;
  body.events = [{ name: input.name, params: eventParams }];
  return body;
}
