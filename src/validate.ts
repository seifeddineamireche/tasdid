import { CURRENCY_DECIMALS } from './money.js';
import { PaymentInputError } from './errors.js';
import type { CreatePaymentLinkInput } from './types.js';

const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isAllowedUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return true;
    // Plain http only for local development.
    return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/** Lists every problem in `input`. An empty list means it is valid. */
export function paymentInputIssues(input: CreatePaymentLinkInput): string[] {
  const issues: string[] = [];
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) {
    issues.push('amount must be a positive integer in minor units (for example 19900 for 199.00 SAR)');
  }
  const currency = typeof input.currency === 'string' ? input.currency : '';
  if (!/^[A-Z]{3}$/.test(currency)) {
    issues.push('currency must be an upper-case ISO 4217 code such as "SAR"');
  } else if (CURRENCY_DECIMALS[currency] === undefined) {
    issues.push(`unsupported currency ${currency}`);
  }
  if (typeof input.description !== 'string' || input.description.trim() === '') {
    issues.push('description is required');
  }
  if (input.customer) {
    if (typeof input.customer.name !== 'string' || input.customer.name.trim() === '') {
      issues.push('customer.name is required when customer is given');
    }
    if (input.customer.email !== undefined && !EMAIL.test(input.customer.email)) {
      issues.push('customer.email is not a valid email address');
    }
    if (input.customer.phone !== undefined && !E164.test(input.customer.phone)) {
      issues.push('customer.phone must be in E.164 form, for example +966500000000');
    }
  }
  if (input.reference !== undefined && (typeof input.reference !== 'string' || input.reference.trim() === '')) {
    issues.push('reference must be a non-empty string when given');
  }
  for (const key of ['returnUrl', 'webhookUrl'] as const) {
    const value = input[key];
    if (value !== undefined && !isAllowedUrl(value)) {
      issues.push(`${key} must be an https URL (http is accepted only for localhost)`);
    }
  }
  if (input.metadata !== undefined && (input.metadata === null || typeof input.metadata !== 'object' || Array.isArray(input.metadata))) {
    issues.push('metadata must be an object of string values');
  } else if (input.metadata !== undefined) {
    for (const [key, value] of Object.entries(input.metadata)) {
      if (typeof value !== 'string') issues.push(`metadata.${key} must be a string`);
    }
  }
  return issues;
}

/** Throws PaymentInputError listing every problem in `input`. */
export function assertValidPaymentInput(input: CreatePaymentLinkInput): void {
  const issues = paymentInputIssues(input);
  if (issues.length > 0) throw new PaymentInputError(issues);
}
