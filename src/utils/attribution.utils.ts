/**
 * Ad-attribution fields captured on the website and saved on a NEW user row only.
 * Column names are fixed here; they are never taken from client input.
 * Existing users are never updated with these values (see auth.controller.ts).
 */
export const ATTRIBUTION_KEYS = [
  'gclid',
  'gbraid',
  'wbraid',
  'fbclid',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'landing_page',
] as const;

export type AttributionKey = (typeof ATTRIBUTION_KEYS)[number];
export type Attribution = Record<AttributionKey, string | null>;

const MAX_LEN = 500;

/**
 * Accepts the optional `attribution` object from the request body.
 * Returns one entry per whitelisted key (null when missing/invalid), or null when nothing usable was sent.
 */
export function sanitizeAttribution(input: unknown): Attribution | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const src = input as Record<string, unknown>;

  const out = {} as Attribution;
  let any = false;
  for (const key of ATTRIBUTION_KEYS) {
    const raw = src[key];
    let value: string | null = null;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed) value = trimmed.slice(0, MAX_LEN);
    }
    out[key] = value;
    if (value) any = true;
  }
  return any ? out : null;
}

/** Values for an INSERT in ATTRIBUTION_KEYS order (nulls where nothing was captured). */
export function attributionValues(attr: Attribution | null): Array<string | null> {
  return ATTRIBUTION_KEYS.map((key) => (attr ? attr[key] : null));
}

/** Column list for an INSERT, quoted, in the same order as attributionValues(). */
export const ATTRIBUTION_COLUMNS_SQL = ATTRIBUTION_KEYS.map((k) => `"${k}"`).join(', ');

/** Client platforms that may be recorded on a new user. Anything else is stored as NULL. */
export const PLATFORMS = ['web', 'android', 'ios'] as const;
export type Platform = (typeof PLATFORMS)[number];

/** Returns a whitelisted platform value, or null when missing or unknown. */
export function sanitizePlatform(input: unknown): Platform | null {
  if (typeof input !== 'string') return null;
  const v = input.trim().toLowerCase();
  return (PLATFORMS as readonly string[]).includes(v) ? (v as Platform) : null;
}
