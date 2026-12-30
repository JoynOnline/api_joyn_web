import { scrubString } from './redact.js';

const PROVIDER_BODY_MAX = 500;

/**
 * Error serializer used for the `err` key.
 *
 * Keeps what is needed to diagnose a failure (type, message, code, status, stack)
 * and drops the raw axios request/config objects, which carry URLs with API keys
 * and Authorization headers. A provider response body is kept only as a short,
 * scrubbed excerpt.
 */
export function errSerializer(err: unknown): unknown {
  if (!err || typeof err !== 'object') return err;
  const e = err as Record<string, any>;

  const out: Record<string, unknown> = {
    type: e.name || 'Error',
    message: scrubString(String(e.message ?? '')),
  };
  if (e.code !== undefined) out.code = e.code;

  const status = e.statusCode ?? e.httpStatus ?? e.response?.status;
  if (status !== undefined) out.httpStatus = status;

  if (typeof e.stack === 'string') out.stack = scrubString(e.stack);

  const body = e.response?.data;
  if (body !== undefined && body !== null) {
    const text = typeof body === 'string' ? body : safeStringify(body);
    out.providerResponse = scrubString(text).slice(0, PROVIDER_BODY_MAX);
  }

  return out;
}

/** Request serializer: method, route URL (no query string), status. Never bodies or headers. */
export function reqSerializer(req: any): unknown {
  if (!req || typeof req !== 'object') return req;
  const url = typeof req.url === 'string' ? req.url.split('?')[0] : req.url;
  return { method: req.method, url: scrubString(String(url ?? '')), remoteAddress: req.socket?.remoteAddress ?? req.ip };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '[unserialisable]';
  }
}
