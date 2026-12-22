import { createHmac } from 'node:crypto';
import { ConfigurationError, GatewayError, PaymentInputError, WebhookVerificationError } from '../errors.js';
import { bodyText, getHeader, joinUrl, requestJson, resolveClientOptions, safeEqual } from '../http.js';
import type { ResolvedClientOptions } from '../http.js';
import { currencyDecimals, toMajorNumber, toMinor } from '../money.js';
import type {
  ClientOptions,
  CreatePaymentLinkInput,
  PaymentGateway,
  PaymentLink,
  PaymentRecord,
  PaymentStatus,
  WebhookRequest
} from '../types.js';
import { assertValidPaymentInput } from '../validate.js';

/** API host. https://developers.tap.company/reference/retrieve-a-charges shows https://api.tap.company/v2/charges/{charge_id}. */
const DEFAULT_BASE_URL = 'https://api.tap.company/v2';

/**
 * Currencies Tap lists as supported: https://support.tap.company/en/support/solutions/articles/153000140299-what-currencies-are-supported-by-tap-payments-
 * That article says "10 currencies" but names nine; the tenth is not known, so it is not accepted here.
 */
const SUPPORTED_CURRENCIES: readonly string[] = ['AED', 'BHD', 'EUR', 'GBP', 'KWD', 'OMR', 'QAR', 'SAR', 'USD'];

export interface TapOptions extends ClientOptions {
  /**
   * Tap secret API key, sent as `Authorization: Bearer <key>`. The same key signs webhooks
   * (the `hashstring` header), so no separate webhook secret exists.
   * Docs: https://developers.tap.company/reference/api-endpoint and https://developers.tap.company/docs/webhook
   *
   * The docs do not define key prefixes. This library treats `sk_test_` as a test key and
   * `sk_live_` as a live key (the format shown in Tap's dashboard and third-party material) and
   * throws ConfigurationError for any other prefix, rather than guess the mode.
   */
  secretKey: string;
}

/**
 * Tap Payments gateway: hosted payment page through the Charges API.
 *
 * Status mapping (charge `status`, https://developers.tap.company/docs/charges):
 *
 * | Tap status                                                    | PaymentStatus |
 * | ------------------------------------------------------------- | ------------- |
 * | INITIATED, IN_PROGRESS / "IN PROGRESS" (named only for Fawry) | pending       |
 * | CAPTURED                                                      | paid          |
 * | FAILED, DECLINED, RESTRICTED                                  | failed        |
 * | ABANDONED, CANCELLED, VOID                                    | cancelled     |
 * | TIMEDOUT                                                      | expired       |
 * | UNKNOWN or any other value                                    | unknown       |
 *
 * Tap's charge statuses include no refund state, so 'refunded' is never returned.
 *
 * Amounts: Tap takes and returns decimal major units (for example 1.500 KWD). This class converts
 * from and to minor units with money.ts.
 */
export class TapGateway implements PaymentGateway {
  readonly id = 'tap' as const;
  readonly testMode: boolean;
  private readonly secretKey: string;
  private readonly baseUrl: string;
  private readonly client: ResolvedClientOptions;

  constructor(options: TapOptions) {
    const key = typeof options?.secretKey === 'string' ? options.secretKey.trim() : '';
    if (key === '') throw new ConfigurationError('tap: secretKey is required');
    if (key.startsWith('sk_test_')) this.testMode = true;
    else if (key.startsWith('sk_live_')) this.testMode = false;
    else throw new ConfigurationError('tap: secretKey must start with sk_test_ or sk_live_');
    this.secretKey = key;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.client = resolveClientOptions(options);
  }

  /**
   * Creates a charge and returns its hosted payment page (`transaction.url`).
   *
   * Tap requires `customer.first_name`, `customer.email` and `redirect.url`, so `customer` (with
   * `email`) and `returnUrl` are required here; PaymentInputError is thrown without them. The
   * customer's whole name is sent as `first_name`; no last name is invented.
   */
  async createPaymentLink(input: CreatePaymentLinkInput): Promise<PaymentLink> {
    assertValidPaymentInput(input);
    if (!SUPPORTED_CURRENCIES.includes(input.currency)) {
      throw new PaymentInputError([`tap does not support currency ${input.currency}`]);
    }
    const missing: string[] = [];
    if (!input.customer) missing.push('customer is required by Tap (customer.name and customer.email)');
    else if (!input.customer.email) missing.push('customer.email is required by Tap');
    if (!input.returnUrl) missing.push('returnUrl is required by Tap (redirect.url)');
    if (missing.length > 0 || !input.customer?.email || !input.returnUrl) throw new PaymentInputError(missing);

    const customer: Record<string, unknown> = {
      first_name: input.customer.name,
      email: input.customer.email
    };
    if (input.customer.phone !== undefined) customer['phone'] = splitPhone(input.customer.phone);

    const body: Record<string, unknown> = {
      amount: toMajorNumber(input.amount, input.currency),
      currency: input.currency,
      description: input.description,
      customer,
      source: { id: 'src_all' },
      redirect: { url: input.returnUrl }
    };
    if (input.reference !== undefined) body['reference'] = { order: input.reference };
    if (input.webhookUrl !== undefined) body['post'] = { url: input.webhookUrl };
    if (input.metadata !== undefined) body['metadata'] = { ...input.metadata };

    // https://developers.tap.company/reference/create-a-charge
    const response = await requestJson(
      'tap',
      {
        method: 'POST',
        url: joinUrl(this.baseUrl, 'charges/'),
        headers: { Authorization: `Bearer ${this.secretKey}` },
        body
      },
      this.client
    );
    if (response.status < 200 || response.status >= 300) throw tapError(response.status, response.body, response.text);
    const charge = asRecord(response.body);
    const id = charge ? asString(charge['id']) : undefined;
    const url = charge ? asString(asRecord(charge['transaction'])?.['url']) : undefined;
    if (!charge || !id || !url) {
      throw new GatewayError('tap', response.status, 'response has no charge id or transaction.url', response.body);
    }
    const gatewayStatus = asString(charge['status']) ?? 'UNKNOWN';
    return {
      gateway: 'tap',
      id,
      url,
      amount: input.amount,
      currency: input.currency,
      status: mapStatus(gatewayStatus),
      gatewayStatus,
      testMode: this.testMode,
      raw: response.body
    };
  }

  /** Reads a charge: https://developers.tap.company/reference/retrieve-a-charges (GET /v2/charges/{charge_id}). */
  async getPayment(id: string): Promise<PaymentRecord> {
    if (typeof id !== 'string' || id.trim() === '') throw new PaymentInputError(['charge id is required']);
    const response = await requestJson(
      'tap',
      {
        method: 'GET',
        url: joinUrl(this.baseUrl, `charges/${encodeURIComponent(id.trim())}`),
        headers: { Authorization: `Bearer ${this.secretKey}` }
      },
      this.client
    );
    if (response.status < 200 || response.status >= 300) throw tapError(response.status, response.body, response.text);
    const charge = asRecord(response.body);
    if (!charge) throw new GatewayError('tap', response.status, 'response is not a JSON object', response.text);
    const record = recordFromCharge(charge, this.testMode);
    if (!record) throw new GatewayError('tap', response.status, 'response is not a valid charge', response.body);
    return record;
  }

  /**
   * Verifies a charge webhook (https://developers.tap.company/docs/webhook).
   *
   * Tap sends the lower-case hex HMAC-SHA256 in the `hashstring` header. The key is the secret API
   * key. The signed text is the concatenation, with no separators, of
   * `x_id{id}x_amount{amount}x_currency{currency}x_gateway_reference{reference.gateway}`
   * `x_payment_reference{reference.payment}x_status{status}x_created{transaction.created}`,
   * where the amount is rounded to the currency's decimals (3 for KWD/BHD/OMR/JOD, 2 for the rest)
   * and a missing gateway reference is empty. The docs do not state the hex case; comparison here
   * ignores case.
   *
   * Only `object: "charge"` payloads are accepted. Authorize, refund and invoice webhooks use other
   * formulas and are rejected as not a payment.
   *
   * The returned record holds only signed values (id, amount, currency, status) and this client's
   * own `testMode`. `reference.order` and `live_mode` are not covered by the hashstring, so the
   * record has no `reference`; read it with getPayment(id). `raw` is the unverified payload.
   *
   * A valid webhook proves who sent it, not that it is fresh or unique. Call getPayment() before
   * fulfilling an order, and make fulfilment idempotent.
   */
  verifyWebhook(request: WebhookRequest): PaymentRecord {
    const given = getHeader(request.headers, 'hashstring');
    if (!given || given.trim() === '') throw new WebhookVerificationError('tap: missing hashstring header');
    let payload: unknown;
    try {
      payload = JSON.parse(bodyText(request.body));
    } catch {
      throw new WebhookVerificationError('tap: webhook body is not valid JSON');
    }
    const charge = asRecord(payload);
    if (!charge || charge['object'] !== 'charge') {
      throw new WebhookVerificationError('tap: webhook is not a charge notification');
    }
    const id = asString(charge['id']);
    const currency = asString(charge['currency']);
    const status = asString(charge['status']);
    const rawAmount = charge['amount'];
    const amountNumber =
      typeof rawAmount === 'string' && /^\d+(?:\.\d+)?$/.test(rawAmount) ? Number(rawAmount) : rawAmount;
    if (!id || !currency || !status || typeof amountNumber !== 'number' || !Number.isFinite(amountNumber) || amountNumber < 0) {
      throw new WebhookVerificationError('tap: webhook charge is missing id, amount, currency or status');
    }
    // Strict shapes: a value that could contain another field's key ("x_amount...") is refused, so
    // the signed text cannot be split differently from how Tap built it.
    if (!/^[A-Za-z]+_[A-Za-z0-9]+$/.test(id) || !/^[A-Z]{3}$/.test(currency) || !/^[A-Z_]+$/.test(status)) {
      throw new WebhookVerificationError('tap: webhook charge has a malformed id, currency or status');
    }
    let decimals: number;
    try {
      decimals = currencyDecimals(currency);
    } catch {
      throw new WebhookVerificationError(`tap: unknown currency ${currency} in webhook`);
    }
    const reference = asRecord(charge['reference']);
    const created = asText(asRecord(charge['transaction'])?.['created']) ?? '';
    const gatewayRef = asText(reference?.['gateway']) ?? '';
    const paymentRef = asText(reference?.['payment']) ?? '';
    const KEY_TEXT = /x_(?:id|amount|currency|gateway_reference|payment_reference|status|created)/;
    if ([gatewayRef, paymentRef, created].some((value) => KEY_TEXT.test(value))) {
      throw new WebhookVerificationError('tap: webhook has a value that looks like a signed field name');
    }
    const amountText = amountNumber.toFixed(decimals);
    const signed =
      `x_id${id}x_amount${amountText}x_currency${currency}` +
      `x_gateway_reference${gatewayRef}x_payment_reference${paymentRef}` +
      `x_status${status}x_created${created}`;
    const expected = createHmac('sha256', this.secretKey).update(signed, 'utf8').digest('hex');
    if (!safeEqual(expected, given.trim().toLowerCase())) {
      throw new WebhookVerificationError('tap: hashstring does not match');
    }
    let amount: number;
    try {
      amount = toMinor(amountText, currency);
    } catch {
      throw new WebhookVerificationError('tap: webhook amount could not be read');
    }
    // Only signed values (id, amount, currency, status) and this client's own key mode. `reference`
    // and `live_mode` are not signed, so they are not trusted; `raw` is the unverified payload.
    return {
      gateway: 'tap',
      id,
      status: mapStatus(status),
      gatewayStatus: status,
      amount,
      currency,
      testMode: this.testMode,
      raw: charge
    };
  }
}

function recordFromCharge(charge: Record<string, unknown>, keyIsTest: boolean): PaymentRecord | undefined {
  const id = asString(charge['id']);
  const currency = asString(charge['currency']);
  const raw = charge['amount'];
  const amountMajor = typeof raw === 'number' || typeof raw === 'string' ? raw : undefined;
  if (!id || !currency || amountMajor === undefined) return undefined;
  let amount: number;
  try {
    // Round to the currency's decimals first: Tap documents the amount as rounded for signing.
    amount = toMinor(Number(amountMajor).toFixed(currencyDecimals(currency)), currency);
  } catch {
    return undefined;
  }
  const gatewayStatus = asString(charge['status']) ?? 'UNKNOWN';
  const order = asString(asRecord(charge['reference'])?.['order']);
  const liveMode = charge['live_mode'];
  const record: PaymentRecord = {
    gateway: 'tap',
    id,
    status: mapStatus(gatewayStatus),
    gatewayStatus,
    amount,
    currency,
    testMode: typeof liveMode === 'boolean' ? !liveMode : keyIsTest,
    raw: charge
  };
  if (order !== undefined) record.reference = order;
  return record;
}

function mapStatus(status: string): PaymentStatus {
  switch (status.toUpperCase()) {
    case 'INITIATED':
    case 'IN_PROGRESS':
    case 'IN PROGRESS':
      return 'pending';
    case 'CAPTURED':
      return 'paid';
    case 'FAILED':
    case 'DECLINED':
    case 'RESTRICTED':
      return 'failed';
    case 'ABANDONED':
    case 'CANCELLED':
    case 'VOID':
      return 'cancelled';
    case 'TIMEDOUT':
      return 'expired';
    default:
      return 'unknown';
  }
}

function tapError(status: number, body: unknown, text: string): GatewayError {
  const parsed = asRecord(body);
  const errors = parsed?.['errors'];
  const first = Array.isArray(errors) ? asRecord(errors[0]) : undefined;
  const message =
    asString(first?.['description']) ?? asString(parsed?.['message']) ?? (text.trim() !== '' ? text.trim().slice(0, 300) : `HTTP ${status}`);
  return new GatewayError('tap', status, message, body ?? text);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A non-empty string, or a finite number as text (Tap sends timestamps as strings, but a number must not break the signed text). */
function asText(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return asString(value);
}

/**
 * ITU-T E.164 country calling codes. They are prefix-free: no code is the start of another, so the
 * first 1, 2 or 3 digits that form a listed code are the code. Shared codes (+1, +7) are one entry.
 */
const CALLING_CODES: ReadonlySet<string> = new Set(
  [
    '1 7',
    '20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49',
    '51 52 53 54 55 56 57 58 60 61 62 63 64 65 66',
    '81 82 84 86 90 91 92 93 94 95 98',
    '211 212 213 216 218',
    '220 221 222 223 224 225 226 227 228 229 230 231 232 233 234 235 236 237 238 239',
    '240 241 242 243 244 245 246 247 248 249 250 251 252 253 254 255 256 257 258',
    '260 261 262 263 264 265 266 267 268 269',
    '290 291 297 298 299',
    '350 351 352 353 354 355 356 357 358 359',
    '370 371 372 373 374 375 376 377 378 380 381 382 383 385 386 387 389',
    '420 421 423',
    '500 501 502 503 504 505 506 507 508 509',
    '590 591 592 593 594 595 596 597 598 599',
    '670 672 673 674 675 676 677 678 679 680 681 682 683 685 686 687 688 689 690 691 692',
    '850 852 853 855 856 880 886',
    '960 961 962 963 964 965 966 967 968',
    '970 971 972 973 974 975 976 977',
    '992 993 994 995 996 998'
  ]
    .join(' ')
    .split(' ')
);

/**
 * Splits an E.164 number ("+96551234567") into the calling code and the national number.
 * Tap's schema types both `phone.country_code` and `phone.number` as integers, so the national
 * number must not start with 0 (the integer would lose it).
 */
export function splitPhone(e164: string): { country_code: number; number: number } {
  const digits = e164.startsWith('+') ? e164.slice(1) : e164;
  if (!/^[1-9]\d{6,14}$/.test(digits)) {
    throw new PaymentInputError([`customer.phone ${e164} is not an E.164 number`]);
  }
  for (const length of [1, 2, 3]) {
    const code = digits.slice(0, length);
    if (!CALLING_CODES.has(code)) continue;
    const national = digits.slice(length);
    if (national.length < 4) break;
    if (national.startsWith('0')) {
      throw new PaymentInputError([`customer.phone ${e164}: Tap takes the national number as an integer, which cannot keep a leading 0`]);
    }
    return { country_code: Number(code), number: Number(national) };
  }
  throw new PaymentInputError([`customer.phone ${e164} has an unknown country calling code`]);
}
