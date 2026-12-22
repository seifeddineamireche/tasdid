import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertValidPaymentInput, paymentInputIssues } from '../src/validate.js';
import { PaymentInputError } from '../src/errors.js';
import type { CreatePaymentLinkInput } from '../src/types.js';

function valid(): CreatePaymentLinkInput {
  return { amount: 19900, currency: 'SAR', description: 'Order 1042' };
}

function withOverrides(overrides: Record<string, unknown>): CreatePaymentLinkInput {
  return { ...valid(), ...overrides } as unknown as CreatePaymentLinkInput;
}

function hasIssue(input: CreatePaymentLinkInput, fragment: string): boolean {
  return paymentInputIssues(input).some((issue) => issue.includes(fragment));
}

test('a minimal valid input has no issues', () => {
  assert.deepEqual(paymentInputIssues(valid()), []);
});

test('a full valid input has no issues', () => {
  const input: CreatePaymentLinkInput = {
    ...valid(),
    customer: { name: 'Sara', email: 'sara@example.com', phone: '+966500000000' },
    reference: 'INV-1042',
    returnUrl: 'https://shop.example.com/thanks',
    webhookUrl: 'https://shop.example.com/hooks/pay',
    metadata: { cart: 'abc' }
  };
  assert.deepEqual(paymentInputIssues(input), []);
});

test('amount: zero, negative, fractional and NaN are refused', () => {
  for (const amount of [0, -100, 10.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(hasIssue(withOverrides({ amount }), 'amount must be a positive integer'), String(amount));
  }
});

test('amount: a string is refused', () => {
  assert.ok(hasIssue(withOverrides({ amount: '100' }), 'amount must be a positive integer'));
});

test('currency: lower case and wrong length are refused', () => {
  assert.ok(hasIssue(withOverrides({ currency: 'sar' }), 'upper-case ISO 4217'));
  assert.ok(hasIssue(withOverrides({ currency: 'SARR' }), 'upper-case ISO 4217'));
  assert.ok(hasIssue(withOverrides({ currency: undefined }), 'upper-case ISO 4217'));
});

test('currency: an unknown but well-formed code is unsupported', () => {
  assert.ok(hasIssue(withOverrides({ currency: 'XYZ' }), 'unsupported currency XYZ'));
});

test('description: empty and blank are refused', () => {
  assert.ok(hasIssue(withOverrides({ description: '' }), 'description is required'));
  assert.ok(hasIssue(withOverrides({ description: '   ' }), 'description is required'));
  assert.ok(hasIssue(withOverrides({ description: undefined }), 'description is required'));
});

test('customer.name: required when customer is given', () => {
  assert.ok(hasIssue(withOverrides({ customer: { name: '' } }), 'customer.name is required'));
  assert.ok(hasIssue(withOverrides({ customer: { name: '  ' } }), 'customer.name is required'));
});

test('customer.email: must look like an email address', () => {
  assert.ok(hasIssue(withOverrides({ customer: { name: 'Sara', email: 'not-an-email' } }), 'customer.email'));
  assert.ok(hasIssue(withOverrides({ customer: { name: 'Sara', email: 'a b@example.com' } }), 'customer.email'));
});

test('customer.phone: must be E.164', () => {
  for (const phone of ['0500000000', '+0500000000', '+96650', '966500000000', '+966 50 000 0000']) {
    assert.ok(hasIssue(withOverrides({ customer: { name: 'Sara', phone } }), 'customer.phone'), phone);
  }
});

test('reference: a blank reference is refused', () => {
  assert.ok(hasIssue(withOverrides({ reference: '' }), 'reference must be a non-empty string'));
  assert.ok(hasIssue(withOverrides({ reference: '  ' }), 'reference must be a non-empty string'));
});

test('returnUrl and webhookUrl: https is required, http only for localhost', () => {
  for (const key of ['returnUrl', 'webhookUrl']) {
    assert.ok(hasIssue(withOverrides({ [key]: 'http://example.com/x' }), `${key} must be an https URL`), key);
    assert.ok(hasIssue(withOverrides({ [key]: 'not a url' }), `${key} must be an https URL`), key);
    assert.ok(hasIssue(withOverrides({ [key]: 'ftp://example.com/x' }), `${key} must be an https URL`), key);
    assert.deepEqual(paymentInputIssues(withOverrides({ [key]: 'https://example.com/x' })), [], key);
    assert.deepEqual(paymentInputIssues(withOverrides({ [key]: 'http://localhost:3000/x' })), [], key);
    assert.deepEqual(paymentInputIssues(withOverrides({ [key]: 'http://127.0.0.1:3000/x' })), [], key);
  }
});

test('metadata: values must be strings', () => {
  assert.ok(hasIssue(withOverrides({ metadata: { count: 3 } }), 'metadata.count must be a string'));
});

test('every problem is listed, not just the first', () => {
  const issues = paymentInputIssues(withOverrides({ amount: 0, currency: 'xx', description: '' }));
  assert.equal(issues.length, 3);
});

test('assertValidPaymentInput: returns for a valid input', () => {
  assert.doesNotThrow(() => assertValidPaymentInput(valid()));
});

test('assertValidPaymentInput: throws PaymentInputError carrying issues', () => {
  const input = withOverrides({ amount: -1, description: '' });
  assert.throws(
    () => assertValidPaymentInput(input),
    (err: unknown) => {
      assert.ok(err instanceof PaymentInputError);
      assert.equal(err.issues.length, 2);
      assert.deepEqual(err.issues, paymentInputIssues(input));
      assert.match(err.message, /^Invalid payment input: /);
      assert.equal(err.name, 'PaymentInputError');
      return true;
    }
  );
});

test('metadata: null, arrays and non-objects are refused without throwing', () => {
  for (const metadata of [null, ['a'], 'text']) {
    const input = { ...valid(), metadata } as unknown as CreatePaymentLinkInput;
    assert.ok(paymentInputIssues(input).includes('metadata must be an object of string values'));
  }
});
