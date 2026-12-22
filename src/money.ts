import { PaymentInputError } from './errors.js';

/**
 * ISO 4217 minor-unit exponents for the currencies these gateways handle. A currency not listed
 * here is refused rather than guessed, because a wrong exponent sends the wrong amount.
 */
export const CURRENCY_DECIMALS: Readonly<Record<string, number>> = {
  AED: 2,
  BHD: 3,
  DZD: 2,
  EGP: 2,
  EUR: 2,
  GBP: 2,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LBP: 2,
  LYD: 3,
  MAD: 2,
  OMR: 3,
  PKR: 2,
  QAR: 2,
  SAR: 2,
  TND: 3,
  TRY: 2,
  USD: 2,
  YER: 2
};

/** Number of decimals of `currency` (ISO 4217). Throws PaymentInputError for unknown codes. */
export function currencyDecimals(currency: string): number {
  const decimals = CURRENCY_DECIMALS[currency.toUpperCase()];
  if (decimals === undefined) {
    throw new PaymentInputError([`unsupported currency ${currency}`]);
  }
  return decimals;
}

/** Minor units to a decimal string in major units: (1500, 'KWD') gives "1.500", (19900, 'SAR') gives "199.00". */
export function toMajorString(amountMinor: number, currency: string): string {
  const decimals = currencyDecimals(currency);
  if (!Number.isSafeInteger(amountMinor)) {
    throw new PaymentInputError([`amount must be an integer number of minor units, got ${amountMinor}`]);
  }
  const negative = amountMinor < 0;
  const digits = String(Math.abs(amountMinor)).padStart(decimals + 1, '0');
  const whole = decimals === 0 ? digits : digits.slice(0, -decimals);
  const fraction = decimals === 0 ? '' : `.${digits.slice(-decimals)}`;
  return `${negative ? '-' : ''}${whole}${fraction}`;
}

/** Minor units to a number in major units, for APIs that take a JSON number: (1500, 'KWD') gives 1.5. */
export function toMajorNumber(amountMinor: number, currency: string): number {
  return Number(toMajorString(amountMinor, currency));
}

/**
 * A major-unit amount (number or decimal string) to minor units: ("1.5", 'KWD') gives 1500.
 * Throws PaymentInputError when the value has more decimals than the currency allows.
 */
export function toMinor(amountMajor: number | string, currency: string): number {
  const decimals = currencyDecimals(currency);
  const text = typeof amountMajor === 'number' ? numberToPlainString(amountMajor) : amountMajor.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new PaymentInputError([`amount ${String(amountMajor)} is not a decimal number`]);
  }
  const [, sign = '', whole = '0', rawFraction = ''] = match;
  const fraction = rawFraction.replace(/0+$/, '');
  if (fraction.length > decimals) {
    throw new PaymentInputError([`amount ${text} has more than ${decimals} decimals for ${currency.toUpperCase()}`]);
  }
  const minor = Number(`${whole}${fraction.padEnd(decimals, '0')}`);
  if (!Number.isSafeInteger(minor)) {
    throw new PaymentInputError([`amount ${text} is too large`]);
  }
  return sign === '-' && minor !== 0 ? -minor : minor;
}

function numberToPlainString(value: number): string {
  // String(0.1) is "0.1": the shortest text that reads back as the same double, which is what a
  // caller typed. Exponent forms ("1e-7", "1e+21") are not amounts anyone means; refuse them.
  const text = String(value);
  if (!Number.isFinite(value) || /e/i.test(text)) {
    throw new PaymentInputError([`amount ${text} is not a plain decimal number`]);
  }
  return text;
}
