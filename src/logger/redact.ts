/*
 * Secret redaction for every log line.
 *
 * Two layers:
 *  1. Key names: any object key matching SECRET_KEY_RE is replaced with [REDACTED].
 *  2. Values: strings are scanned for bearer tokens, JWTs, provider API keys that
 *     appear in URL paths or query strings, and secret-looking query parameters.
 *
 * Pure functions, no imports from the app, so they are safe to load from anywhere.
 */

export const REDACTED = '[REDACTED]';

const SECRET_KEY_RE = /password|passwd|secret|token|authorization|cookie|api[_-]?key|otp|totp|pin$/i;

const MAX_DEPTH = 6;
const MAX_STRING = 2000;

const VALUE_PATTERNS: Array<[RegExp, string]> = [
  // Authorization headers and bearer tokens
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
  // JSON Web Tokens (three base64url segments, header starts with eyJ)
  [/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED_JWT]'],
  // 2Factor.in puts the API key in the path: /API/V1/<key>/SMS/... (case-sensitive, so our lowercase /api/v1/ routes are untouched)
  [/(\/API\/V1\/)[^/\s"'?]+/g, '$1[REDACTED]'],
  // Secret-looking query parameters: ?apikey=..., &token=..., &key=...
  [/([?&](?:api[_-]?key|access[_-]?token|token|key|password|otp|secret)=)[^&\s"'#]+/gi, '$1[REDACTED]'],
];

/** Scrub secret-looking substrings out of a free-text string. */
export function scrubString(input: string): string {
  let out = input.length > MAX_STRING ? input.slice(0, MAX_STRING) + '…[truncated]' : input;
  for (const [re, replacement] of VALUE_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/**
 * Walk a log object and return a redacted copy.
 * Never mutates the input. Handles cycles and very deep objects defensively.
 */
export function redactObject(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (value === null || typeof value !== 'object') return value;
  // Errors, requests, sockets and other class instances are left as-is here:
  // their own serializers (serializers.ts) handle them, and walking them would
  // drop non-enumerable fields such as Error.message and Error.stack.
  if (!Array.isArray(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
  }
  if (depth >= MAX_DEPTH) return '[Object: max depth]';
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? REDACTED : redactObject(v, depth + 1, seen);
  }
  return out;
}

/**
 * Pino `redact` paths for the request objects Fastify logs.
 * Path-based, so they cover values that the regex layer would not see by key name.
 */
export const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.body.password',
  'req.body.otp',
  'req.body.token',
  'req.body.refreshToken',
  'res.headers["set-cookie"]',
  // axios error objects carry the full request (URL with API keys, auth headers)
  'err.config',
  'err.request',
  'err.response.config',
  'err.response.request',
  'err.response.headers',
];
