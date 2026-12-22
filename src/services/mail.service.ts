/* ------------------------------------------------------------------
 * Minimal SMTP mail sender (no npm packages needed).
 * Uses the mailbox on your own mail server (MilesWeb) to send email.
 *
 * .env:
 *   SMTP_HOST=mail.joynonline.com        (or the server name MilesWeb shows for the mailbox)
 *   SMTP_PORT=465                        (465 = SSL, 587 = STARTTLS)
 *   SMTP_SECURE=                         (optional: true = SSL from the start; default is true only for port 465)
 *   SMTP_USER=info@joynonline.com        (full mailbox address)
 *   SMTP_PASS=<mailbox password>
 *   SMTP_FROM=info@joynonline.com        (optional, defaults to SMTP_USER)
 *   SMTP_ALLOW_INVALID_CERT=false        (only set true if the host's SSL certificate does not match SMTP_HOST)
 * ------------------------------------------------------------------ */
import net from 'net';
import tls from 'tls';
import crypto from 'crypto';

export type MailAttachment = { filename: string; contentType: string; content: any /* Buffer */ };
export type MailMessage = {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  attachments?: MailAttachment[];
};

function env(): Record<string, string | undefined> {
  return ((globalThis as any).process?.env || {}) as Record<string, string | undefined>;
}

const B = (globalThis as any).Buffer;

export function smtpConfigured(): boolean {
  const e = env();
  return !!(e.SMTP_HOST && e.SMTP_USER && e.SMTP_PASS);
}

function oneLine(s: string): string {
  return String(s || '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeHeader(s: string): string {
  const v = oneLine(s);
  return /^[\x20-\x7e]*$/.test(v) ? v : '=?UTF-8?B?' + B.from(v, 'utf8').toString('base64') + '?=';
}

function safeAddress(a: string): string {
  const v = oneLine(a);
  if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v)) throw new Error('Invalid email address: ' + v);
  return v;
}

function b64lines(buf: any): string {
  return B.from(buf).toString('base64').replace(/.{1,76}/g, '$&\r\n');
}

function safeFilename(name: string): string {
  return oneLine(name).replace(/["\\]/g, '_').slice(0, 120) || 'attachment';
}

export function buildMime(from: string, msg: MailMessage): string {
  const mixed = 'mix_' + crypto.randomBytes(12).toString('hex');
  const alt = 'alt_' + crypto.randomBytes(12).toString('hex');
  const domain = from.split('@')[1] || 'localhost';
  const headers = [
    `From: JOYN Website <${from}>`,
    `To: <${safeAddress(msg.to)}>`,
    ...(msg.replyTo ? [`Reply-To: <${safeAddress(msg.replyTo)}>`] : []),
    `Subject: ${encodeHeader(msg.subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomBytes(16).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${mixed}"`
  ];
  const parts: string[] = [];
  parts.push(
    `--${mixed}\r\nContent-Type: multipart/alternative; boundary="${alt}"\r\n\r\n` +
      `--${alt}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(B.from(msg.text, 'utf8'))}` +
      `--${alt}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(B.from(msg.html, 'utf8'))}` +
      `--${alt}--\r\n`
  );
  for (const a of msg.attachments || []) {
    const fn = safeFilename(a.filename);
    parts.push(
      `--${mixed}\r\nContent-Type: ${oneLine(a.contentType) || 'application/octet-stream'}; name="${fn}"\r\n` +
        `Content-Disposition: attachment; filename="${fn}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64lines(a.content)}`
    );
  }
  return headers.join('\r\n') + '\r\n\r\n' + parts.join('') + `--${mixed}--\r\n`;
}

/** Small line-based SMTP conversation over a socket. */
class SmtpConn {
  private sock: any;
  private buf = '';
  private waiters: Array<(line: string | null, err?: any) => void> = [];
  private lines: string[] = [];
  private failed: any = null;

  constructor(sock: any) {
    this.attach(sock);
  }

  attach(sock: any) {
    this.sock = sock;
    this.buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        const w = this.waiters.shift();
        if (w) w(line);
        else this.lines.push(line);
      }
    });
    const fail = (err: any) => {
      this.failed = err || new Error('SMTP connection closed');
      while (this.waiters.length) this.waiters.shift()!(null, this.failed);
    };
    sock.on('error', fail);
    sock.on('close', () => fail(new Error('SMTP connection closed')));
  }

  detach() {
    this.sock.removeAllListeners('data');
    this.sock.removeAllListeners('error');
    this.sock.removeAllListeners('close');
  }

  private nextLine(): Promise<string> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      this.waiters.push((line, err) => (line === null ? reject(err) : resolve(line)));
    });
  }

  async read(expect: number[]): Promise<string> {
    let all = '';
    for (;;) {
      const line = await this.nextLine();
      all += line + '\n';
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const code = parseInt(line.slice(0, 3), 10);
        if (!expect.includes(code)) {
          const e: any = new Error('SMTP error: ' + all.trim());
          e.smtpCode = code;
          throw e;
        }
        return all;
      }
    }
  }

  write(s: string) {
    this.sock.write(s);
  }

  async cmd(s: string, expect: number[]): Promise<string> {
    this.write(s + '\r\n');
    return this.read(expect);
  }

  end() {
    try {
      this.sock.end();
    } catch (_) {}
  }
}

function connectSocket(host: string, port: number, secure: boolean, rejectUnauthorized: boolean, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const onErr = (err: any) => reject(err);
    const sock: any = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized }, () => resolve(sock))
      : net.connect({ host, port }, () => resolve(sock));
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error('SMTP timeout')));
    sock.once('error', onErr);
  });
}

function upgradeTls(sock: any, host: string, rejectUnauthorized: boolean): Promise<any> {
  return new Promise((resolve, reject) => {
    const t: any = tls.connect({ socket: sock, servername: host, rejectUnauthorized }, () => resolve(t));
    t.once('error', reject);
  });
}

export async function sendMail(msg: MailMessage): Promise<void> {
  const e = env();
  const host = (e.SMTP_HOST || '').trim();
  const port = parseInt(e.SMTP_PORT || '465', 10);
  const user = (e.SMTP_USER || '').trim();
  const pass = e.SMTP_PASS || '';
  const from = safeAddress((e.SMTP_FROM || user).trim());
  const secure = e.SMTP_SECURE ? e.SMTP_SECURE === 'true' : port === 465;
  const rejectUnauthorized = e.SMTP_ALLOW_INVALID_CERT !== 'true';
  if (!host || !user || !pass) throw new Error('SMTP is not configured (SMTP_HOST / SMTP_USER / SMTP_PASS).');

  const data = buildMime(from, msg)
    .split('\r\n')
    .map((l) => (l.startsWith('.') ? '.' + l : l))
    .join('\r\n');

  let sock = await connectSocket(host, port, secure, rejectUnauthorized, 30000);
  const c = new SmtpConn(sock);
  try {
    await c.read([220]);
    const ehloName = from.split('@')[1] || 'localhost';
    let ehlo = await c.cmd(`EHLO ${ehloName}`, [250]);
    if (!secure) {
      if (!/STARTTLS/i.test(ehlo)) throw new Error('SMTP server does not offer STARTTLS on port ' + port + '. Use port 465.');
      await c.cmd('STARTTLS', [220]);
      c.detach();
      sock = await upgradeTls(sock, host, rejectUnauthorized);
      sock.setTimeout(30000, () => sock.destroy(new Error('SMTP timeout')));
      c.attach(sock);
      ehlo = await c.cmd(`EHLO ${ehloName}`, [250]);
    }
    if (/AUTH[ =][^\n]*PLAIN/i.test(ehlo)) {
      await c.cmd('AUTH PLAIN ' + B.from(`\u0000${user}\u0000${pass}`, 'utf8').toString('base64'), [235]);
    } else {
      await c.cmd('AUTH LOGIN', [334]);
      await c.cmd(B.from(user, 'utf8').toString('base64'), [334]);
      await c.cmd(B.from(pass, 'utf8').toString('base64'), [235]);
    }
    await c.cmd(`MAIL FROM:<${from}>`, [250]);
    await c.cmd(`RCPT TO:<${safeAddress(msg.to)}>`, [250, 251]);
    await c.cmd('DATA', [354]);
    c.write(data.endsWith('\r\n') ? data : data + '\r\n');
    await c.cmd('.', [250]);
    try {
      await c.cmd('QUIT', [221]);
    } catch (_) {}
  } finally {
    c.end();
  }
}
