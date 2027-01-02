/* ------------------------------------------------------------------
 * Website forms -> email (replaces FormSubmit)
 *   POST /api/v1/forms/contact   JSON   -> CONTACT_TO  (default info@joynonline.com)
 *   POST /api/v1/forms/careers   multipart/form-data with CV -> CAREERS_TO (default careers@joynonline.com)
 *   POST /api/v1/forms/demo      JSON   -> demo_requests table, then CONTACT_TO
 * Email is sent with the SMTP settings in .env (see services/mail.service.ts).
 * Success is only reported after the mail server has accepted the email.
 * ------------------------------------------------------------------ */
import { FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { sendMail, smtpConfigured } from '../services/mail.service.js';
import { getDbPool } from '../db/connection.js';

const B = (globalThis as any).Buffer;

function env(): Record<string, string | undefined> {
  return ((globalThis as any).process?.env || {}) as Record<string, string | undefined>;
}

/* ---------------- small helpers ---------------- */
const MAX_CV_BYTES = 5 * 1024 * 1024;
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/;

function str(v: any, max: number): string {
  if (v === undefined || v === null) return '';
  return String(v).replace(/\u0000/g, '').trim().slice(0, max);
}

function esc(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function phoneDigits(p: string): string {
  return String(p || '').replace(/\D/g, '').slice(-10);
}

function reference(prefix: string): string {
  const d = new Date();
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  return `${prefix}-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function clientIp(req: FastifyRequest): string {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.ip || 'unknown';
}

/* per-IP limit just for these forms: N submissions per window */
const formBuckets = new Map<string, { count: number; resetAt: number }>();
function tooMany(key: string, max: number, windowMs: number): number {
  const now = Date.now();
  if (formBuckets.size > 5000) {
    for (const [k, r] of formBuckets) if (now > r.resetAt) formBuckets.delete(k);
  }
  let r = formBuckets.get(key);
  if (!r || now > r.resetAt) {
    r = { count: 0, resetAt: now + windowMs };
    formBuckets.set(key, r);
  }
  r.count++;
  return r.count > max ? Math.ceil((r.resetAt - now) / 1000) : 0;
}

function table(rows: Array<[string, string]>, title: string, ref: string): { html: string; text: string } {
  const trs = rows
    .map(
      ([k, v]) =>
        `<tr><th align="left" valign="top" style="padding:8px 12px;background:#F2F6FF;border:1px solid #DCE3F0;font:600 13px Arial,sans-serif;color:#0B1220;white-space:nowrap">${esc(k)}</th>` +
        `<td style="padding:8px 12px;border:1px solid #DCE3F0;font:14px/1.5 Arial,sans-serif;color:#0B1220;white-space:pre-wrap">${esc(v || '—')}</td></tr>`
    )
    .join('');
  const html =
    `<div style="font-family:Arial,sans-serif;color:#0B1220"><h2 style="margin:0 0 4px;font-size:18px">${esc(title)}</h2>` +
    `<p style="margin:0 0 14px;color:#5B6475;font-size:13px">Reference ${esc(ref)} · sent from joynonline.com · reply to this email to answer the sender</p>` +
    `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;max-width:680px">${trs}</table></div>`;
  const text = `${title}\nReference ${ref}\n\n` + rows.map(([k, v]) => `${k}: ${v || '-'}`).join('\n') + '\n';
  return { html, text };
}

async function deliver(reply: FastifyReply, ref: string, send: () => Promise<void>, what: string) {
  if (!smtpConfigured()) {
    console.error(`[forms] ${what}: SMTP is not configured in .env`);
    return reply.status(503).send({ success: false, message: 'This form is not connected yet. Please try again later.' });
  }
  try {
    await send();
    console.log(`[forms] ${what} sent`, ref);
    return reply.send({ success: true, referenceId: ref });
  } catch (err: any) {
    console.error(`[forms] ${what} email failed`, ref, err?.message || err);
    return reply.status(502).send({ success: false, message: 'We couldn’t send your message right now. Please try again in a few minutes.' });
  }
}

/* ---------------- Contact form ---------------- */
const TOPICS: Record<string, string> = {
  demo: 'Product demo',
  setup: 'Help getting started',
  support: 'Support',
  partnership: 'Partnership',
  other: 'Something else'
};
const BUSINESS_TYPES: Record<string, string> = {
  retail: 'Retail store',
  wholesale: 'Wholesale',
  distribution: 'Distribution',
  services: 'Services',
  manufacturing: 'Manufacturing',
  other: 'Other'
};

export async function contactFormHandler(req: FastifyRequest, reply: FastifyReply) {
  const b = (req.body || {}) as any;
  if (str(b.website, 200) || str(b._honey, 200)) return reply.send({ success: true, referenceId: '' }); // honeypot

  const wait = tooMany('contact:' + clientIp(req), 5, 10 * 60 * 1000);
  if (wait) return reply.status(429).header('Retry-After', String(wait)).send({ success: false, message: 'Too many messages in a short time. Please wait a few minutes and try again.' });

  const name = str(b.name, 100);
  const phone = phoneDigits(str(b.phone, 30));
  const email = str(b.email, 200);
  const topicKey = str(b.topic, 40);
  const message = str(b.message, 4000);
  const businessName = str(b.businessName, 150);
  const businessType = str(b.businessType, 40);
  const pref = str(b.preferredContact, 20);

  if (name.length < 2) return reply.status(400).send({ success: false, message: 'Please enter your name.' });
  if (!/^[6-9]\d{9}$/.test(phone)) return reply.status(400).send({ success: false, message: 'Please enter a valid 10-digit mobile number.' });
  if (email && !EMAIL_RE.test(email)) return reply.status(400).send({ success: false, message: 'Please enter a valid email address.' });
  if (!topicKey) return reply.status(400).send({ success: false, message: 'Choose a topic.' });
  if (message.length < 5) return reply.status(400).send({ success: false, message: 'Please write a short message.' });

  const topic = TOPICS[topicKey] || topicKey;
  const ref = reference('ENQ');
  const utm = b.utm && typeof b.utm === 'object' ? Object.entries(b.utm).map(([k, v]) => `${k}=${str(v, 100)}`).join(', ') : '';
  const { html, text } = table(
    [
      ['Topic', topic],
      ['Name', name],
      ['Mobile', '+91 ' + phone],
      ['Email', email],
      ['Business name', businessName],
      ['Business type', BUSINESS_TYPES[businessType] || businessType],
      ['Preferred contact', pref ? pref[0].toUpperCase() + pref.slice(1) : ''],
      ['Message', message],
      ['Page', str(b.page, 300)],
      ['Referrer', str(b.referrer, 300)],
      ['Campaign (UTM)', utm],
      ['IP address', clientIp(req)]
    ],
    `New enquiry: ${topic}`,
    ref
  );
  const to = (env().CONTACT_TO || 'info@joynonline.com').trim();
  return deliver(
    reply,
    ref,
    () => sendMail({ to, subject: `New enquiry: ${topic} — ${name}`, html, text, replyTo: email || undefined }),
    'contact'
  );
}

/* ---------------- Demo request popup ---------------- */
// Must equal the <option> text of the popup in joyn_web_app/index.html.
const TURNOVERS = ['Below ₹10 lakh', '₹10 lakh – ₹50 lakh', '₹50 lakh – ₹1 crore', '₹1 crore – ₹5 crore', 'Above ₹5 crore'];
const EMPLOYEE_RANGES = ['1 – 5', '6 – 10', '11 – 25', '26 – 50', 'More than 50'];
const TRANSACTION_RANGES = ['Below 25', '25 – 50', '51 – 100', '101 – 500', 'More than 500'];

// Success means the request is saved. A failed email is only recorded (email_sent stays false).
export async function demoFormHandler(req: FastifyRequest, reply: FastifyReply) {
  const b = (req.body || {}) as any;
  if (str(b.website, 200) || str(b._honey, 200)) return reply.send({ success: true, referenceId: '' }); // honeypot

  const wait = tooMany('demo:' + clientIp(req), 5, 10 * 60 * 1000);
  if (wait) return reply.status(429).header('Retry-After', String(wait)).send({ success: false, message: 'Too many requests in a short time. Please wait a few minutes and try again.' });

  const mobile = phoneDigits(str(b.mobile, 30));
  const city = str(b.city, 200);
  const turnover = str(b.annual_turnover, 100);
  const employees = str(b.employees, 100);
  const transactions = str(b.daily_transactions, 100);

  if (!/^[6-9]\d{9}$/.test(mobile)) return reply.status(400).send({ success: false, message: 'Please enter a valid 10-digit mobile number.' });
  if (city.length < 2 || city.length > 80) return reply.status(400).send({ success: false, message: 'Please enter your city.' });
  if (!TURNOVERS.includes(turnover)) return reply.status(400).send({ success: false, message: 'Please select your annual turnover.' });
  if (!EMPLOYEE_RANGES.includes(employees)) return reply.status(400).send({ success: false, message: 'Please select your team size.' });
  if (!TRANSACTION_RANGES.includes(transactions)) return reply.status(400).send({ success: false, message: 'Please select your daily transactions.' });

  const ref = reference('DEM');
  const page = str(b.page, 300);
  const ip = clientIp(req).slice(0, 64);
  try {
    await getDbPool().query(
      `INSERT INTO demo_requests
         (reference_id, mobile, city, annual_turnover, employees, daily_transactions, page, ip_address, email_sent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)`,
      [ref, mobile, city, turnover, employees, transactions, page, ip]
    );
  } catch (err: any) {
    console.error('[forms] demo save failed', ref, err?.message || err);
    return reply.status(500).send({ success: false, message: 'We couldn’t save your request right now. Please try again in a few minutes.' });
  }

  if (!smtpConfigured()) {
    console.error('[forms] demo: SMTP is not configured in .env', ref);
    return reply.send({ success: true, referenceId: ref });
  }

  const { html, text } = table(
    [
      ['Mobile', '+91 ' + mobile],
      ['City', city],
      ['Annual turnover', turnover],
      ['Employees', employees],
      ['Daily transactions', transactions],
      ['Page', page],
      ['IP address', ip]
    ],
    'New demo request',
    ref
  );
  const to = (env().CONTACT_TO || 'info@joynonline.com').trim();
  try {
    await sendMail({ to, subject: `New demo request — ${city}`, html, text });
  } catch (err: any) {
    console.error('[forms] demo email failed', ref, err?.message || err);
    return reply.send({ success: true, referenceId: ref });
  }
  console.log('[forms] demo sent', ref);

  try {
    await getDbPool().query('UPDATE demo_requests SET email_sent = true WHERE reference_id = $1', [ref]);
  } catch (err: any) {
    console.error('[forms] demo email_sent update failed', ref, err?.message || err);
  }
  return reply.send({ success: true, referenceId: ref });
}

/* ---------------- Careers form (multipart) ---------------- */
type Part = { name: string; filename?: string; contentType?: string; data: any };

/** Parses a multipart/form-data body (Buffer). Returns null if malformed. */
export function parseMultipart(body: any, contentType: string): Part[] | null {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m || !B.isBuffer(body)) return null;
  const boundary = B.from('--' + (m[1] || m[2]).trim());
  const parts: Part[] = [];
  let pos = body.indexOf(boundary);
  if (pos < 0) return null;
  while (parts.length < 30) {
    pos += boundary.length;
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break; // closing "--"
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;
    const headEnd = body.indexOf('\r\n\r\n', pos);
    if (headEnd < 0) return null;
    const head = body.slice(pos, headEnd).toString('utf8');
    const next = body.indexOf(boundary, headEnd + 4);
    if (next < 0) return null;
    let dataEnd = next;
    if (body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) dataEnd -= 2;
    const data = body.slice(headEnd + 4, dataEnd);
    const disp = /content-disposition:[^\r\n]*/i.exec(head)?.[0] || '';
    const name = /\bname="([^"]*)"/i.exec(disp)?.[1] || '';
    const fnm = /\bfilename="([^"]*)"/i.exec(disp);
    const ct = /content-type:\s*([^\r\n;]+)/i.exec(head)?.[1]?.trim();
    if (name) parts.push({ name, filename: fnm ? fnm[1] : undefined, contentType: ct, data });
    pos = next;
  }
  return parts;
}

function cvKind(filename: string, data: any): { ext: string; type: string } | null {
  const ext = (/\.([a-z0-9]+)$/i.exec(filename || '')?.[1] || '').toLowerCase();
  const head = data.slice(0, 8);
  const isPdf = head.slice(0, 5).toString('latin1') === '%PDF-';
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04; // DOCX
  const isOle = head.toString('hex') === 'd0cf11e0a1b11ae1'; // DOC
  if (ext === 'pdf' && isPdf) return { ext, type: 'application/pdf' };
  if (ext === 'docx' && isZip) return { ext, type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  if (ext === 'doc' && isOle) return { ext, type: 'application/msword' };
  return null;
}

export async function careersFormHandler(req: FastifyRequest, reply: FastifyReply) {
  const parts = parseMultipart(req.body, String(req.headers['content-type'] || ''));
  if (!parts) return reply.status(400).send({ success: false, message: 'The application could not be read. Please try again.' });

  const f: Record<string, string> = {};
  let cv: Part | null = null;
  for (const p of parts) {
    if (p.filename !== undefined) {
      if (p.name === 'cv' && !cv) cv = p;
    } else if (!(p.name in f)) {
      f[p.name] = p.data.toString('utf8').replace(/\u0000/g, '');
    }
  }
  if (str(f.website, 200)) return reply.send({ success: true, referenceId: '' }); // honeypot

  const wait = tooMany('careers:' + clientIp(req), 5, 30 * 60 * 1000);
  if (wait) return reply.status(429).header('Retry-After', String(wait)).send({ success: false, message: 'Too many attempts. Please wait a while and try again.' });

  const name = str(f.name, 100);
  const phone = phoneDigits(str(f.phone, 30));
  const email = str(f.email, 200);
  const jobTitle = str(f.jobTitle, 120) || (str(f.jobId, 60) === 'general' ? 'General application' : str(f.jobId, 60));
  const why = str(f.why, 5000);
  let portfolio = str(f.portfolio, 500);
  if (portfolio && !/^https?:\/\//i.test(portfolio)) portfolio = '';

  if (name.length < 2) return reply.status(400).send({ success: false, message: 'Please enter your full name.' });
  if (!/^[6-9]\d{9}$/.test(phone)) return reply.status(400).send({ success: false, message: 'Please enter a valid 10-digit mobile number.' });
  if (!EMAIL_RE.test(email)) return reply.status(400).send({ success: false, message: 'Please enter a valid email address.' });
  if (!jobTitle) return reply.status(400).send({ success: false, message: 'Please choose a role.' });
  if (why.length < 50) return reply.status(400).send({ success: false, message: 'Please tell us a little more about why we should choose you (at least 50 characters).' });
  if (str(f.consent, 10) !== 'true') return reply.status(400).send({ success: false, message: 'Please accept the consent checkbox.' });
  if (!cv || !cv.data.length) return reply.status(400).send({ success: false, message: 'Please attach your CV.' });
  if (cv.data.length > MAX_CV_BYTES) return reply.status(413).send({ success: false, message: 'Your CV is too large. Please upload a file under 5 MB.' });
  const kind = cvKind(cv.filename || '', cv.data);
  if (!kind) return reply.status(415).send({ success: false, message: 'This file type isn’t accepted. Please upload a PDF, DOC or DOCX.' });

  const ref = reference('APP');
  const cleanName = name.replace(/[^\p{L}\p{N} ]/gu, '').trim().replace(/\s+/g, '-') || 'Applicant';
  const cvName = `CV-${cleanName}-${ref}.${kind.ext}`;
  const { html, text } = table(
    [
      ['Role', jobTitle],
      ['Name', name],
      ['Mobile', '+91 ' + phone],
      ['Email', email],
      ['Portfolio', portfolio],
      ['Why should we choose you?', why],
      ['CV', `${cvName} (attached, original name: ${str(cv.filename, 150)})`],
      ['Applied from', str(f.pageUrl, 300)],
      ['IP address', clientIp(req)]
    ],
    `New job application: ${jobTitle}`,
    ref
  );
  const to = (env().CAREERS_TO || 'careers@joynonline.com').trim();
  return deliver(
    reply,
    ref,
    () =>
      sendMail({
        to,
        subject: `New job application: ${jobTitle} — ${name}`,
        html,
        text,
        replyTo: email,
        attachments: [{ filename: cvName, contentType: kind.type, content: cv!.data }]
      }),
    'careers'
  );
}
