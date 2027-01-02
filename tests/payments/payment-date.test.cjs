// Payment date tests for POST /payments (Payment In and Payment Out share one handler).
// Run with: node tests\payments\run-payment-date-tests.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const BUILD = process.env.PAYMENT_DATE_BUILD_DIR || path.join(os.tmpdir(), 'joyn-payment-date-build');
const SRC = process.env.SRC_ROOT || path.resolve(__dirname, '..', '..', 'src');
const { parsePaymentDate, INVALID_PAYMENT_DATE_MESSAGE } = require(path.join(BUILD, 'utils', 'payment-date.utils.js'));

const handlerSource = fs.readFileSync(path.join(SRC, 'controllers', 'payments.controller.ts'), 'utf8');

// ---------------------------------------------------------------------------
test('DD/MM/YYYY (app format) becomes YYYY-MM-DD', () => {
  assert.equal(parsePaymentDate('30/12/2026'), '2026-12-30');
});

test('05/12/2026 is 5 December, not 12 May', () => {
  assert.equal(parsePaymentDate('05/12/2026'), '2026-12-05');
  assert.equal(parsePaymentDate('01/02/2026'), '2026-02-01');
});

test('DD-MM-YYYY with dashes is accepted', () => {
  assert.equal(parsePaymentDate('05-12-2026'), '2026-12-05');
});

test('YYYY-MM-DD (API format) is accepted unchanged', () => {
  assert.equal(parsePaymentDate('2026-12-30'), '2026-12-30');
});

test('single-digit day and month are accepted and zero-padded', () => {
  assert.equal(parsePaymentDate('5/3/2026'), '2026-03-05');
});

test('surrounding spaces are ignored', () => {
  assert.equal(parsePaymentDate('  30/12/2026 '), '2026-12-30');
});

test('leap day is accepted only in a leap year', () => {
  assert.equal(parsePaymentDate('29/02/2028'), '2028-02-29');
  assert.equal(parsePaymentDate('29/02/2026'), null);
});

test('impossible calendar dates are rejected (no rollover)', () => {
  assert.equal(parsePaymentDate('31/02/2026'), null);
  assert.equal(parsePaymentDate('31/04/2026'), null);
  assert.equal(parsePaymentDate('2026-02-30'), null);
});

test('out-of-range month or day is rejected', () => {
  assert.equal(parsePaymentDate('30/13/2026'), null);
  assert.equal(parsePaymentDate('00/12/2026'), null);
  assert.equal(parsePaymentDate('2026-00-10'), null);
});

test('the Invalid Date string Flutter once caused is rejected', () => {
  assert.equal(parsePaymentDate('NaN-NaN-NaNTNaN:NaN:NaN'), null);
  assert.equal(parsePaymentDate('0NaN-NaN-NaN'), null);
});

test('other formats, free text and non-strings are rejected', () => {
  assert.equal(parsePaymentDate(''), null);
  assert.equal(parsePaymentDate('30 Dec 2026'), null);
  assert.equal(parsePaymentDate('2026/12/30'), null);
  assert.equal(parsePaymentDate('2026-12-30T10:00:00Z'), null);
  assert.equal(parsePaymentDate('30/12/26'), null);
  assert.equal(parsePaymentDate(20261230), null);
  assert.equal(parsePaymentDate(null), null);
  assert.equal(parsePaymentDate(undefined), null);
  assert.equal(parsePaymentDate({ date: '30/12/2026' }), null);
});

test('the 400 message names the accepted formats', () => {
  assert.match(INVALID_PAYMENT_DATE_MESSAGE, /DD\/MM\/YYYY/);
  assert.match(INVALID_PAYMENT_DATE_MESSAGE, /YYYY-MM-DD/);
});

// ---------------------------------------------------------------------------
// Source checks on the handler: strict parsing is used, and invalid input returns 400
// before any transaction starts. The same code path serves Payment In and Payment Out.

function handlerBody() {
  const start = handlerSource.indexOf('export async function createPaymentHandler');
  assert.notEqual(start, -1, 'createPaymentHandler not found');
  const end = handlerSource.indexOf('\nexport async function', start + 10);
  return end === -1 ? handlerSource.slice(start) : handlerSource.slice(start, end);
}

test('handler no longer uses the JavaScript Date parser on the request date', () => {
  assert.doesNotMatch(handlerBody(), /new Date\(date\)/);
  assert.doesNotMatch(handlerSource, /new Date\(paymentDate\)/);
});

test('handler validates the date with parsePaymentDate', () => {
  assert.match(handlerBody(), /const paymentDate = hasDate \? parsePaymentDate\(date\) : getIstDateString\(\);/);
});

test('invalid date returns 400 with the shared message', () => {
  const body = handlerBody();
  assert.match(body, /if \(!paymentDate\) \{[\s\S]{0,120}?status\(400\)\.send\(\{ success: false, message: INVALID_PAYMENT_DATE_MESSAGE \}\)/);
});

test('date validation happens before the transaction starts', () => {
  const body = handlerBody();
  const validateAt = body.indexOf('parsePaymentDate(date)');
  const beginAt = body.indexOf("await client.query('BEGIN')");
  assert.notEqual(validateAt, -1);
  assert.notEqual(beginAt, -1);
  assert.ok(validateAt < beginAt, 'validation must run before BEGIN');
});

test('the 400 path releases the database client', () => {
  const body = handlerBody();
  const guardAt = body.indexOf('if (!paymentDate) {');
  const releaseAt = body.indexOf('client.release();', guardAt);
  const replyAt = body.indexOf('INVALID_PAYMENT_DATE_MESSAGE', guardAt);
  assert.ok(releaseAt > guardAt && releaseAt < replyAt, 'client must be released before the 400 reply');
});

test('validation does not depend on payment direction (Payment In and Payment Out)', () => {
  const body = handlerBody();
  const guardAt = body.indexOf('if (!paymentDate) {');
  const before = body.slice(body.indexOf('const hasDate'), guardAt);
  assert.doesNotMatch(before, /isPaymentOut|isOutFlag/);
});
