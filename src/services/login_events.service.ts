import type { FastifyRequest } from 'fastify';
import { isIP } from 'node:net';
import type { Platform } from '../utils/attribution.utils.js';

/**
 * Login history shown on the admin Users page (table user_login_events, migrate_admin_users.cjs).
 * Recording is best effort: it must never fail or change a customer's login.
 * OTPs, tokens and phone numbers are never stored here.
 */
type Queryable = { query: (sql: string, params?: any[]) => Promise<any> };

export type LoginMethod = 'Phone' | 'Google';
export interface ClientInfo { device: string | null; platform: string | null; os: string | null; browser: string | null }

const MAX_FAILURES_PER_HOUR = 20;

/** Best-effort device details. `declared` is the platform the client sent at login (web / android / ios). */
export function describeClient(userAgent: string | undefined, declared: Platform | null): ClientInfo {
  const ua = userAgent || '';
  const isBrowser = /^Mozilla\//.test(ua);

  const android = /Android(?: (\d+(?:\.\d+)?))?/.exec(ua);
  const ios = /(iPhone|iPad).*? OS (\d+(?:_\d+)?)/.exec(ua);
  const isAndroid = !!android || declared === 'android' || /okhttp|Dalvik/i.test(ua);
  const isIos = !!ios || declared === 'ios' || /CFNetwork/.test(ua);

  let device: string | null = null;
  let os: string | null = null;
  if (isIos) {
    device = ios?.[1] || 'iPhone';
    os = ios ? `iOS ${ios[2].replace('_', '.')}` : 'iOS';
  } else if (isAndroid) {
    device = 'Android';
    os = android?.[1] ? `Android ${android[1]}` : 'Android';
  } else if (/Windows/.test(ua)) {
    device = os = 'Windows';
  } else if (/Macintosh|Mac OS X/.test(ua)) {
    device = 'Mac';
    os = 'macOS';
  } else if (/Linux|X11|CrOS/.test(ua)) {
    device = os = 'Linux';
  }

  const isApp = declared === 'android' || declared === 'ios' || (declared !== 'web' && !isBrowser && (isAndroid || isIos));
  const platform = isApp ? 'Mobile App' : declared === 'web' || isBrowser ? 'Web' : null;

  let browser: string | null = null;
  if (isApp) browser = isIos ? 'iOS App' : 'Android App';
  else if (/Edg(e|A|iOS)?\//.test(ua)) browser = 'Edge';
  else if (/OPR\//.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser\//.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';

  return { device, platform, os, browser };
}

/** The last X-Forwarded-For entry is added by our own proxy; earlier entries can be forged by the client. */
export function clientIp(req: Pick<FastifyRequest, 'headers' | 'ip'>): string | null {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').pop()!.trim();
  const ip = forwarded || req.ip || '';
  return isIP(ip) ? ip : null;
}

function clientValues(req: FastifyRequest, platform: Platform | null) {
  const userAgent = req.headers['user-agent'];
  const c = describeClient(userAgent, platform);
  return [clientIp(req), (userAgent || '').slice(0, 400) || null, c.device, c.platform, c.os, c.browser];
}

const COLUMNS = 'user_id, method, success, failure_reason, ip, user_agent, device, platform, os, browser';

export async function recordLoginSuccess(
  db: Queryable, req: FastifyRequest, login: { userId: string; method: LoginMethod; platform: Platform | null }
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO user_login_events (${COLUMNS}) VALUES ($1, $2, TRUE, NULL, $3, $4, $5, $6, $7, $8)`,
      [login.userId, login.method, ...clientValues(req, login.platform)]
    );
  } catch (e: any) {
    console.error('[login-events] success not recorded:', e?.code || e?.message);
  }
}

/** Saved only when the number belongs to an existing user, and capped so an attacker cannot fill the table. */
export async function recordOtpFailure(
  db: Queryable, req: FastifyRequest, attempt: { phone: string; platform: Platform | null }
): Promise<void> {
  try {
    await db.query(
      `INSERT INTO user_login_events (${COLUMNS})
       SELECT u.id, 'Phone', FALSE, 'Invalid or expired OTP', $2, $3, $4, $5, $6, $7
         FROM users u
        WHERE u.phone_number = $1
          AND (SELECT COUNT(*) FROM user_login_events e
                WHERE e.user_id = u.id AND NOT e.success AND e.created_at > NOW() - INTERVAL '1 hour') < ${MAX_FAILURES_PER_HOUR}`,
      [attempt.phone, ...clientValues(req, attempt.platform)]
    );
  } catch (e: any) {
    console.error('[login-events] failure not recorded:', e?.code || e?.message);
  }
}
