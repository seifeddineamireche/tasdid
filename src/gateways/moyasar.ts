import { ConfigurationError, GatewayError, PaymentInputError, WebhookVerificationError } from '../errors.js';
import { bodyText, joinUrl, requestJson, resolveClientOptions, safeEqual } from '../http.js';
import type { JsonResponse, ResolvedClientOptions } from '../http.js';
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

/** Moyasar API base URL. https://docs.moyasar.com/api/authentication (examples call https://api.moyasar.com/v1/...). */
const DEFAULT_BASE_URL = 'https://api.moyasar.com/v1';

/**
 * Currencies listed on https://docs.moyasar.com/docs/guides/multi-currency/introduction.md
 * (SAR is the default; the others must be enabled for your account by Moyasar).
 */
export const MOYASAR_CURRENCIES: readonly string[] = ['SAR', 'AED', 'BHD', 'KWD', 'QAR', 'USD'];

/**
 * Smallest amount the invoice API accepts, in minor units ("Must be >= 100").
 * https://docs.moyasar.com/api/invoices/01-create-invoice
 */
const MIN_AMOUNT = 100;

export interface MoyasarOptions extends ClientOptions {
  /**
   * Secret API key, "sk_test_..." or "sk_live_...". Sent as the HTTP Basic username with an empty
   * password. https://docs.moyasar.com/api/authentication
   */
  secretKey: string;
  /**
   * The "Secret Token" you entered when you added the webhook in the Moyasar dashboard. Moyasar puts
   * it in the `secret_token` field of every webhook body. Required by verifyWebhook().
   * https://docs.moyasar.com/docs/guides/dashboard/setting-up-webhooks.md
   */
  webhookSecret?: string;
}

/**
 * Status mapping.
 *
 * Invoice status (getPayment, createPaymentLink):
 *
 * | Moyasar    | PaymentStatus |
 * | ---------- | ------------- |
 * | initiated  | pending       |
 * | on_hold    | pending       |
 * | paid       | paid          |
 * | failed     | failed        |
 * | expired    | expired       |
 * | canceled   | cancelled     |
 * | voided     | cancelled     |
 * | refunded   | refunded      |
 * | other      | unknown       |
 *
 * Payment status (webhook `data.status`):
 *
 * | Moyasar    | PaymentStatus |
 * | ---------- | ------------- |
 * | initiated  | pending       |
 * | authorized | pending       |
 * | paid       | paid          |
 * | captured   | paid          |
 * | failed     | failed        |
 * | expired    | expired       |
 * | voided     | cancelled     |
 * | refunded   | refunded      |
 * | verified   | unknown       |
 * | other      | unknown       |
 *
 * Status lists: https://docs.moyasar.com/api/invoices/04-show-invoice and
 * https://docs.moyasar.com/docs/api/payments/payment-status-reference.md
 */
const INVOICE_STATUS: Readonly<Record<string, PaymentStatus>> = {
  initiated: 'pending',
  on_hold: 'pending',
  paid: 'paid',
  failed: 'failed',
  expired: 'expired',
  canceled: 'cancelled',
  voided: 'cancelled',
  refunded: 'refunded'
};

const PAYMENT_STATUS: Readonly<Record<string, PaymentStatus>> = {
  initiated: 'pending',
  authorized: 'pending',
  paid: 'paid',
  captured: 'paid',
  failed: 'failed',
  expired: 'expired',
  voided: 'cancelled',
  refunded: 'refunded'
};

function mapStatus(table: Readonly<Record<string, PaymentStatus>>, status: string): PaymentStatus {
  return Object.prototype.hasOwnProperty.call(table, status) ? (table[status] ?? 'unknown') : 'unknown';
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Moyasar error body: { type, message, errors: { field: [messages] } }. https://docs.moyasar.com/api/invoices/01-create-invoice */
function errorMessage(response: JsonResponse): string {
  const body = asObject(response.body);
  const parts: string[] = [];
  const message = str(body?.message);
  if (message !== undefined) parts.push(message);
  const errors = asObject(body?.errors);
  if (errors) {
    for (const [field, list] of Object.entries(errors)) {
      const texts = Array.isArray(list) ? list.map(String).join(', ') : String(list);
      parts.push(`${field}: ${texts}`);
    }
  }
  if (parts.length > 0) return `${parts.join('; ')} (HTTP ${response.status})`;
  return `HTTP ${response.status}`;
}

export class MoyasarGateway implements PaymentGateway {
  readonly id = 'moyasar' as const;
  readonly testMode: boolean;
  private readonly secretKey: string;
  private readonly webhookSecret: string | undefined;
  private readonly baseUrl: string;
  private readonly client: ResolvedClientOptions;

  constructor(options: MoyasarOptions) {
    const key = typeof options?.secretKey === 'string' ? options.secretKey.trim() : '';
    if (key === '') throw new ConfigurationError('moyasar: secretKey is required');
    // Key prefixes: https://docs.moyasar.com/api/authentication
    if (key.startsWith('sk_test_')) this.testMode = true;
    else if (key.startsWith('sk_live_')) this.testMode = false;
    else throw new ConfigurationError('moyasar: secretKey must be a secret key starting with "sk_test_" or "sk_live_"');
    this.secretKey = key;
    const secret = options.webhookSecret?.trim();
    this.webhookSecret = secret === undefined || secret === '' ? undefined : secret;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.client = resolveClientOptions(options);
  }

  private authHeader(): string {
    // HTTP Basic: key as username, empty password. https://docs.moyasar.com/api/authentication
    return `Basic ${Buffer.from(`${this.secretKey}:`, 'utf8').toString('base64')}`;
  }

  /**
   * Creates an invoice and returns its hosted checkout page (`url`).
   *
   * Field mapping (https://docs.moyasar.com/api/invoices/01-create-invoice):
   * - amount: minor units, sent unchanged (1.00 SAR = 100, 1.00 KWD = 1000). Minimum 100.
   * - currency, description: as given.
   * - returnUrl -> `success_url` (where the payer goes once the invoice is paid).
   * - webhookUrl -> `callback_url` (Moyasar POSTs the invoice object there when it is paid; a
   *   notification only, no redirect). This is not the dashboard webhook that verifyWebhook() checks.
   * - reference, customer and metadata -> `metadata` (string key/value pairs). The request table
   *   does not list `metadata`, but the invoice object returns it; reference is stored as
   *   `reference`, the customer as `customer_name`, `customer_email` and `customer_phone`.
   *   The documented `phone` field is not used: it sends an SMS and needs special account setup.
   *
   * The currency must be enabled for your Moyasar account; the docs list SAR, AED, BHD, KWD, QAR, USD.
   */
  async createPaymentLink(input: CreatePaymentLinkInput): Promise<PaymentLink> {
    assertValidPaymentInput(input);
    if (!MOYASAR_CURRENCIES.includes(input.currency)) {
      throw new PaymentInputError([
        `moyasar does not support currency ${input.currency} (supported: ${MOYASAR_CURRENCIES.join(', ')})`
      ]);
    }
    if (input.amount < MIN_AMOUNT) {
      throw new PaymentInputError([`moyasar requires amount >= ${MIN_AMOUNT} minor units`]);
    }

    const metadata: Record<string, string> = { ...(input.metadata ?? {}) };
    if (input.reference !== undefined) metadata.reference = input.reference;
    if (input.customer) {
      metadata.customer_name = input.customer.name;
      if (input.customer.email !== undefined) metadata.customer_email = input.customer.email;
      if (input.customer.phone !== undefined) metadata.customer_phone = input.customer.phone;
    }

    const body: JsonObject = {
      amount: input.amount,
      currency: input.currency,
      description: input.description
    };
    if (input.webhookUrl !== undefined) body.callback_url = input.webhookUrl;
    if (input.returnUrl !== undefined) body.success_url = input.returnUrl;
    if (Object.keys(metadata).length > 0) body.metadata = metadata;

    const response = await requestJson(
      'moyasar',
      {
        method: 'POST',
        url: joinUrl(this.baseUrl, 'invoices'),
        headers: { Authorization: this.authHeader() },
        body
      },
      this.client
    );
    if (response.status < 200 || response.status >= 300) {
      throw new GatewayError('moyasar', response.status, errorMessage(response), response.body ?? response.text);
    }
    const invoice = asObject(response.body);
    const id = str(invoice?.id);
    const url = str(invoice?.url);
    if (invoice === undefined || id === undefined || url === undefined) {
      throw new GatewayError(
        'moyasar',
        response.status,
        'invoice response has no id or url',
        response.body ?? response.text
      );
    }
    const gatewayStatus = str(invoice.status) ?? 'unknown';
    return {
      gateway: 'moyasar',
      id,
      url,
      amount: input.amount,
      currency: input.currency,
      status: mapStatus(INVOICE_STATUS, gatewayStatus),
      gatewayStatus,
      testMode: this.testMode,
      raw: response.body
    };
  }

  /**
   * Reads an invoice (the `id` returned by createPaymentLink) with GET /invoices/:id.
   * https://docs.moyasar.com/api/invoices/04-show-invoice
   * The invoice's own `status` is mapped; its `payments` array stays available in `raw`.
   */
  async getPayment(id: string): Promise<PaymentRecord> {
    if (typeof id !== 'string' || id.trim() === '') throw new PaymentInputError(['id is required']);
    const response = await requestJson(
      'moyasar',
      {
        method: 'GET',
        url: joinUrl(this.baseUrl, `invoices/${encodeURIComponent(id.trim())}`),
        headers: { Authorization: this.authHeader() }
      },
      this.client
    );
    if (response.status < 200 || response.status >= 300) {
      throw new GatewayError('moyasar', response.status, errorMessage(response), response.body ?? response.text);
    }
    const invoice = asObject(response.body);
    if (invoice === undefined) {
      throw new GatewayError('moyasar', response.status, 'invoice response is not a JSON object', response.text);
    }
    const gatewayStatus = str(invoice.status) ?? 'unknown';
    const amount = invoice.amount;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
      throw new GatewayError('moyasar', response.status, 'invoice response has no integer amount', response.body);
    }
    const invoiceCurrency = str(invoice.currency);
    if (invoiceCurrency === undefined) {
      throw new GatewayError('moyasar', response.status, 'invoice response has no currency', response.body);
    }
    const record: PaymentRecord = {
      gateway: 'moyasar',
      id: str(invoice.id) ?? id,
      status: mapStatus(INVOICE_STATUS, gatewayStatus),
      gatewayStatus,
      amount,
      currency: invoiceCurrency.toUpperCase(),
      testMode: this.testMode,
      raw: response.body
    };
    const reference = str(asObject(invoice.metadata)?.reference);
    if (reference !== undefined) record.reference = reference;
    return record;
  }

  /**
   * Checks a dashboard webhook and returns the payment it reports.
   *
   * Moyasar documents no signature header. The body is JSON { id, type, created_at, secret_token,
   * account_name, live, data }, and the Secret Token you set for the webhook is described as "a
   * password you need to validate on your server". This method therefore compares `secret_token`
   * from the body with `webhookSecret` in constant time. The docs do not spell out the comparison;
   * this is the only check they describe.
   * https://docs.moyasar.com/docs/api/other/webhooks/webhook-reference.md
   * https://docs.moyasar.com/docs/guides/dashboard/setting-up-webhooks.md
   *
   * Only `payment_*` events (data is a payment) are accepted; other types, such as
   * `webhook_verification` and `card_auth_*`, throw WebhookVerificationError. Event types:
   * https://docs.moyasar.com/docs/api/other/webhooks/available-webhooks.md
   *
   * The returned `id` is the payment's `invoice_id` when present, so it can be passed to
   * getPayment(); otherwise it is the payment id. `status` is the payment status.
   *
   * A valid webhook proves who sent it, not that it is fresh or unique. Call getPayment() before
   * fulfilling an order, and make fulfilment idempotent.
   */
  verifyWebhook(request: WebhookRequest): PaymentRecord {
    if (this.webhookSecret === undefined) {
      throw new ConfigurationError('moyasar: webhookSecret is required to verify webhooks');
    }
    const text = bodyText(request.body);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new WebhookVerificationError('moyasar: webhook body is not valid JSON');
    }
    const payload = asObject(parsed);
    const token = payload?.secret_token;
    if (payload === undefined || typeof token !== 'string' || token === '') {
      throw new WebhookVerificationError('moyasar: webhook has no secret_token');
    }
    if (!safeEqual(token, this.webhookSecret)) {
      throw new WebhookVerificationError('moyasar: webhook secret_token does not match');
    }
    // `live` must agree with the key mode: a live event is refused by a test-key gateway and the reverse.
    if (typeof payload.live === 'boolean' && payload.live === this.testMode) {
      throw new WebhookVerificationError(
        `moyasar: webhook is a ${payload.live ? 'live' : 'test'} event but the gateway uses a ${this.testMode ? 'test' : 'live'} key`
      );
    }
    const type = str(payload.type);
    if (type === undefined || !type.startsWith('payment_')) {
      throw new WebhookVerificationError(`moyasar: webhook event ${type ?? '(none)'} is not a payment event`);
    }
    const data = asObject(payload.data);
    const paymentId = str(data?.id);
    const amount = data?.amount;
    const currency = str(data?.currency);
    if (data === undefined || paymentId === undefined || currency === undefined) {
      throw new WebhookVerificationError('moyasar: webhook data is not a payment');
    }
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
      throw new WebhookVerificationError('moyasar: webhook payment has no integer amount');
    }
    const gatewayStatus = str(data.status) ?? 'unknown';
    // The shared secret must not travel on in the returned record (it would end up in logs).
    const safeRaw: JsonObject = { ...payload };
    delete safeRaw.secret_token;
    const record: PaymentRecord = {
      gateway: 'moyasar',
      id: str(data.invoice_id) ?? paymentId,
      status: mapStatus(PAYMENT_STATUS, gatewayStatus),
      gatewayStatus,
      amount,
      currency: currency.toUpperCase(),
      testMode: this.testMode,
      raw: safeRaw
    };
    const reference = str(asObject(data.metadata)?.reference);
    if (reference !== undefined) record.reference = reference;
    return record;
  }
}
