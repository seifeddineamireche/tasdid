import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CURRENCY_DECIMALS,
  currencyDecimals,
  toMajorNumber,
  toMajorString,
  toMinor
} from '../src/money.js';
import { PaymentInputError } from '../src/errors.js';

test('currencyDecimals: known codes', () => {
  assert.equal(currencyDecimals('SAR'), 2);
  assert.equal(currencyDecimals('EGP'), 2);
  assert.equal(currencyDecimals('KWD'), 3);
  assert.equal(currencyDecimals('BHD'), 3);
  assert.equal(currencyDecimals('OMR'), 3);
});

test('currencyDecimals: lower-case input is accepted', () => {
  assert.equal(currencyDecimals('kwd'), 3);
  assert.equal(currencyDecimals('sar'), 2);
});

test('currencyDecimals: an unknown code throws PaymentInputError', () => {
  assert.throws(
    () => currencyDecimals('XYZ'),
    (err: unknown) => err instanceof PaymentInputError && err.issues[0] === 'unsupported currency XYZ'
  );
});

test('CURRENCY_DECIMALS: every entry is 2 or 3', () => {
  for (const [code, decimals] of Object.entries(CURRENCY_DECIMALS)) {
    assert.match(code, /^[A-Z]{3}$/);
    assert.ok(decimals === 2 || decimals === 3, `${code} has ${decimals}`);
  }
});

test('toMajorString: 2-decimal currency', () => {
  assert.equal(toMajorString(19900, 'SAR'), '199.00');
  assert.equal(toMajorString(150, 'EGP'), '1.50');
});

test('toMajorString: 3-decimal currencies', () => {
  assert.equal(toMajorString(1500, 'KWD'), '1.500');
  assert.equal(toMajorString(2750, 'OMR'), '2.750');
  assert.equal(toMajorString(1234567, 'BHD'), '1234.567');
});

test('toMajorString: zero padding', () => {
  assert.equal(toMajorString(5, 'SAR'), '0.05');
  assert.equal(toMajorString(5, 'KWD'), '0.005');
  assert.equal(toMajorString(0, 'SAR'), '0.00');
  assert.equal(toMajorString(0, 'KWD'), '0.000');
});

test('toMajorString: negative values', () => {
  assert.equal(toMajorString(-1500, 'KWD'), '-1.500');
  assert.equal(toMajorString(-5, 'SAR'), '-0.05');
});

test('toMajorString: rejects non-integers and unsafe integers', () => {
  assert.throws(() => toMajorString(1.5, 'SAR'), PaymentInputError);
  assert.throws(() => toMajorString(Number.NaN, 'SAR'), PaymentInputError);
  assert.throws(() => toMajorString(Number.MAX_SAFE_INTEGER + 1, 'SAR'), PaymentInputError);
});

test('toMajorString: unknown currency throws', () => {
  assert.throws(() => toMajorString(100, 'XYZ'), PaymentInputError);
});

test('toMajorNumber: returns a JSON number', () => {
  assert.equal(toMajorNumber(1500, 'KWD'), 1.5);
  assert.equal(toMajorNumber(19900, 'SAR'), 199);
  assert.equal(toMajorNumber(5, 'KWD'), 0.005);
});

test('toMinor: numbers', () => {
  assert.equal(toMinor(199, 'SAR'), 19900);
  assert.equal(toMinor(1.5, 'KWD'), 1500);
  assert.equal(toMinor(0.1, 'SAR'), 10);
  assert.equal(toMinor(0.005, 'KWD'), 5);
});

test('toMinor: strings', () => {
  assert.equal(toMinor('199.00', 'SAR'), 19900);
  assert.equal(toMinor('1.500', 'KWD'), 1500);
  assert.equal(toMinor('  12.5 ', 'SAR'), 1250);
  assert.equal(toMinor('7', 'KWD'), 7000);
});

test('toMinor: trailing zeros beyond the currency decimals are accepted', () => {
  assert.equal(toMinor('1.500', 'SAR'), 150);
  assert.equal(toMinor('1.5000', 'KWD'), 1500);
});

test('toMinor: negative values', () => {
  assert.equal(toMinor('-2.5', 'SAR'), -250);
  assert.equal(toMinor(-1.5, 'KWD'), -1500);
});

test('toMinor: too many decimals is refused', () => {
  assert.throws(() => toMinor('1.005', 'SAR'), PaymentInputError);
  assert.throws(() => toMinor(0.0001, 'KWD'), PaymentInputError);
});

test('toMinor: exponent forms are refused', () => {
  assert.throws(() => toMinor(1e-7, 'SAR'), PaymentInputError);
  assert.throws(() => toMinor(1e21, 'SAR'), PaymentInputError);
  assert.throws(() => toMinor('1e3', 'SAR'), PaymentInputError);
});

test('toMinor: non-numeric input is refused', () => {
  assert.throws(() => toMinor('', 'SAR'), PaymentInputError);
  assert.throws(() => toMinor('abc', 'SAR'), PaymentInputError);
  assert.throws(() => toMinor('.5', 'SAR'), PaymentInputError);
  assert.throws(() => toMinor('1,5', 'SAR'), PaymentInputError);
  assert.throws(() => toMinor(Number.NaN, 'SAR'), PaymentInputError);
  assert.throws(() => toMinor(Number.POSITIVE_INFINITY, 'SAR'), PaymentInputError);
});

test('toMinor: values beyond the safe integer range are refused', () => {
  assert.throws(() => toMinor('99999999999999999999', 'SAR'), PaymentInputError);
});

test('toMinor: unknown currency throws', () => {
  assert.throws(() => toMinor('1', 'XYZ'), PaymentInputError);
});

test('toMinor and toMajorString round-trip', () => {
  for (const [amount, currency] of [
    [1, 'SAR'],
    [19900, 'SAR'],
    [1, 'KWD'],
    [1234567, 'OMR']
  ] as const) {
    assert.equal(toMinor(toMajorString(amount, currency), currency), amount);
  }
});

test('toMinor: negative zero comes back as plain 0', () => {
  assert.ok(Object.is(toMinor('-0', 'SAR'), 0));
  assert.ok(Object.is(toMinor('-0.00', 'KWD'), 0));
});
