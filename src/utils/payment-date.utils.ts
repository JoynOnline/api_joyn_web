/**
 * Strict parsing for payment dates sent to POST /payments.
 *
 * Accepted formats only:
 *   - YYYY-MM-DD  (the API format; the database DATE value)
 *   - DD/MM/YYYY or DD-MM-YYYY  (the format the app shows and stores)
 *
 * The JavaScript Date parser is deliberately NOT used: `new Date('05/12/2026')` reads the
 * month first (12 May), and `new Date('30/12/2026')` is an Invalid Date.
 *
 * Returns the calendar date as YYYY-MM-DD, or null when the input is not a real date.
 */
export function parsePaymentDate(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const value = input.trim();

  let year: number;
  let month: number;
  let day: number;

  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else {
    const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value);
    if (!dmy) return null;
    day = Number(dmy[1]);
    month = Number(dmy[2]);
    year = Number(dmy[3]);
  }

  // Round-trip through UTC: rejects 31/02, 30/13 and similar values that JavaScript would roll over.
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export const INVALID_PAYMENT_DATE_MESSAGE = 'Invalid payment date. Use DD/MM/YYYY or YYYY-MM-DD.';
