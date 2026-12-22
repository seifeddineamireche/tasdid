import { createHmac, randomUUID } from 'node:crypto';
import { ConfigurationError, GatewayError, PaymentInputError, WebhookVerificationError } from '../errors.js';
import { bodyText, getHeader, joinUrl, requestJson, resolveClientOptions, safeEqual } from '../http.js';
import type { JsonResponse, ResolvedClientOptions } from '../http.js';
import { assertValidPaymentInput } from '../validate.js';
import type {
  ClientOptions,
  CreatePaymentLinkInput,
  PaymentGateway,
  PaymentLink,
  PaymentRecord,
  PaymentStatus,
  WebhookRequest
} from '../types.js';

/**
 * Paymob regional API hosts (https://developers.paymob.com, "Intention API" and the regional
 * base URL table). Test and live use the same host; the keys and integration ids decide the mode.
 *
 *   Egypt         https://accept.paymob.com   (default here)
 *   Oman          https://oman.paymob.com
 *   Saudi Arabia  https://ksa.paymob.com
 *   UAE           https://uae.paymob.com
 *
 * For any region other than Egypt, pass the matching host as `baseUrl`. The key prefix is not used
 * to pick a host, because the docs do not define the prefix for every region.
 */
const DEFAULT_BASE_URL = 'https://accept.paymob.com';

/**
 * Currencies accepted by this wrapper: the national currencies of the four regions above. Paymob
 * itself only accepts the currency configured on the integration id, so the gateway can still
 * answer with an error for a currency your integration does not carry. Pakistan (PKR) uses a
 * different host and is not covered.
 */
const SUPPORTED_CURRENCIES: readonly string[] = ['EGP', 'SAR', 'AED', 'OMR'];

export interface PaymobOptions extends ClientOptions {
  /**
   * The "Secret Key" from the Paymob dashboard (Settings, API Keys). Sent as
   * `Authorization: Token <secret key>` to create intentions. Server side only.
   * Test mode is detected when the key contains `_test_` (for example `egy_sk_test_...`).
   */
  secretKey: string;
  /**
   * The "Public Key" from the dashboard. It goes into the Unified Checkout URL, so it is not
   * secret. Its mode (`_test_` or `_live_`) must match the secret key.
   */
  publicKey: string;
  /** The "HMAC Secret" from the dashboard. Needed by verifyWebhook() only. */
  hmacSecret?: string;
  /**
   * The "API Key" from the dashboard. Needed by getPayment() only: Paymob's transaction inquiry
   * is authenticated with a short-lived auth token that is created from the API Key. Not the
   * same value as the Secret Key.
   */
  apiKey?: string;
  /**
   * Integration ids (the numbers shown for each payment method in the dashboard) offered on the
   * checkout page, sent as `payment_methods`. Their test/live mode must match the secret key.
   */
  integrationIds: number[];
}

/**
 * Paymob (Intention API and Unified Checkout).
 *
 * Status mapping (from the transaction flags; Paymob documents the flags, not a status enum):
 *
 * | Transaction flags                                     | PaymentStatus |
 * | ----------------------------------------------------- | ------------- |
 * | is_voided = true                                      | cancelled     |
 * | is_refunded = true                                    | refunded      |
 * | pending = true                                        | pending       |
 * | success = true, is_auth = true, is_capture = false    | pending       |
 * | success = true                                        | paid          |
 * | success = false and pending = false                   | failed        |
 * | anything else                                         | unknown       |
 *
 * An authorization that has not been captured is reported as `pending`, because the money has not
 * moved. That rule is this library's reading of the flags, not a Paymob definition. `expired` is
 * never returned: the documented transaction fields have no expiry flag. `gatewayStatus` holds
 * the raw flags, for example "success=true;pending=false;is_voided=false;is_refunded=false".
 *
 * The id in the PaymentLink is `ref:<special_reference>`: the reference you passed, or a random
 * one when you passed none. getPayment() accepts that value, or a plain numeric transaction id.
 * The intention id and client secret are in `raw`.
 *
 * Limits: the docs show no way to read an intention with the Secret Key, so getPayment() uses the
 * transaction inquiry endpoints and needs `apiKey`. Before the customer has made an attempt there
 * is no transaction yet, and the inquiry answers with an error.
 */
export class PaymobGateway implements PaymentGateway {
  readonly id = 'paymob' as const;
  readonly testMode: boolean;

  private readonly secretKey: string;
  private readonly publicKey: string;
  private readonly hmacSecret: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly integrationIds: number[];
  private readonly baseUrl: string;
  private readonly client: ResolvedClientOptions;

  constructor(options: PaymobOptions) {
    const secretKey = (options?.secretKey ?? '').trim();
    const publicKey = (options?.publicKey ?? '').trim();
    if (secretKey === '') throw new ConfigurationError('PaymobGateway: secretKey is required');
    if (publicKey === '') throw new ConfigurationError('PaymobGateway: publicKey is required');
    const ids = options.integrationIds;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((n) => Number.isSafeInteger(n) && n > 0)) {
      throw new ConfigurationError('PaymobGateway: integrationIds must be a non-empty array of positive integers');
    }
    const secretIsTest = secretKey.includes('_test_');
    const publicIsTest = publicKey.includes('_test_');
    const publicIsLive = publicKey.includes('_live_');
    // A mixed pair would create intentions that the checkout page cannot open.
    if ((secretIsTest && publicIsLive) || (!secretIsTest && publicIsTest)) {
      throw new ConfigurationError('PaymobGateway: secretKey and publicKey are not both test keys or both live keys');
    }
    this.secretKey = secretKey;
    this.publicKey = publicKey;
    this.hmacSecret = options.hmacSecret?.trim() || undefined;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.integrationIds = [...ids];
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
    this.client = resolveClientOptions(options);
    this.testMode = secretIsTest;
  }

  async createPaymentLink(input: CreatePaymentLinkInput): Promise<PaymentLink> {
    assertValidPaymentInput(input);
    if (!SUPPORTED_CURRENCIES.includes(input.currency)) {
      throw new PaymentInputError([
        `Paymob: currency ${input.currency} is not supported here (supported: ${SUPPORTED_CURRENCIES.join(', ')})`
      ]);
    }

    // Documented required field: billing_data.phone_number. first_name, last_name and email are
    // listed as "typically included". No placeholder values are sent for any of them.
    // https://developers.paymob.com/paymob-docs/developers/intention-apis/create-intention
    const customer = input.customer;
    if (customer === undefined || customer.phone === undefined) {
      throw new PaymentInputError(['customer.phone is required by Paymob (billing_data.phone_number)']);
    }
    const billing: Record<string, string> = { phone_number: customer.phone };
    const nameParts = customer.name.trim().split(/\s+/);
    billing.first_name = nameParts[0] ?? customer.name.trim();
    if (nameParts.length > 1) billing.last_name = nameParts.slice(1).join(' ');
    if (customer.email !== undefined) billing.email = customer.email;

    const specialReference = input.reference ?? randomUUID();
    // `amount` is in minor units ("expressed in cents"), so the input amount goes through as is.
    const body: Record<string, unknown> = {
      amount: input.amount,
      currency: input.currency,
      payment_methods: this.integrationIds,
      items: [{ name: input.description, amount: input.amount }],
      billing_data: billing,
      special_reference: specialReference
    };
    if (input.returnUrl !== undefined) body.redirection_url = input.returnUrl;
    if (input.webhookUrl !== undefined) body.notification_url = input.webhookUrl;
    if (input.metadata !== undefined) body.extras = { ...input.metadata };

    // POST /v1/intention/ with `Authorization: Token <secret key>`.
    // https://developers.paymob.com/paymob-docs/developers/intention-apis/create-intention
    const res = await requestJson(
      'paymob',
      {
        method: 'POST',
        url: joinUrl(this.baseUrl, '/v1/intention/'),
        headers: { Authorization: `Token ${this.secretKey}` },
        body
      },
      this.client
    );
    if (res.status < 200 || res.status >= 300) throw errorFrom(res);
    const data = asRecord(res.body);
    const clientSecret = data?.client_secret;
    if (data === undefined || typeof clientSecret !== 'string' || clientSecret === '') {
      throw new GatewayError('paymob', res.status, 'response has no client_secret', res.body ?? res.text);
    }

    // Unified Checkout URL: {base}/unifiedcheckout/?publicKey=...&clientSecret=...
    // Documented in the Intention API reference of the Paymob integration guide
    // (github.com/PaymobAccept/Paymob-AI-Integration-Skill, references/intention-api.md).
    const url =
      `${joinUrl(this.baseUrl, '/unifiedcheckout/')}` +
      `?publicKey=${encodeURIComponent(this.publicKey)}&clientSecret=${encodeURIComponent(clientSecret)}`;
    return {
      gateway: 'paymob',
      id: `ref:${specialReference}`,
      url,
      amount: input.amount,
      currency: input.currency,
      status: 'pending',
      gatewayStatus: typeof data.status === 'string' ? data.status : 'intended',
      testMode: this.testMode,
      raw: res.body
    };
  }

  /**
   * Reads a transaction. `id` is either `ref:<special_reference>` (the id of a PaymentLink), which
   * returns the last transaction of that order, or a numeric transaction id.
   */
  async getPayment(id: string): Promise<PaymentRecord> {
    if (this.apiKey === undefined) {
      throw new ConfigurationError('PaymobGateway: apiKey is required for getPayment()');
    }
    const reference = id.startsWith('ref:') ? id.slice(4) : undefined;
    if (reference === undefined && !/^\d+$/.test(id)) {
      throw new PaymentInputError([
        'id must be a numeric transaction id or "ref:<special_reference>" (the id of a PaymentLink)'
      ]);
    }
    if (reference === '') throw new PaymentInputError(['id has an empty reference after "ref:"']);

    // Step 1: auth token from the API Key. POST /api/auth/tokens { api_key } returns { token }.
    // Path confirmed in Paymob's official Postman collection, request "Login ( using API key)":
    // POST {{base_url}}/api/auth/tokens with { "api_key": ... }
    // https://github.com/PaymobAccept/API-Postman-Collections/blob/main/Transaction%20Inquiry%20API.postman_collection.json
    const tokenRes = await requestJson(
      'paymob',
      { method: 'POST', url: joinUrl(this.baseUrl, '/api/auth/tokens'), headers: {}, body: { api_key: this.apiKey } },
      this.client
    );
    if (tokenRes.status < 200 || tokenRes.status >= 300) throw errorFrom(tokenRes);
    const token = asRecord(tokenRes.body)?.token;
    if (typeof token !== 'string' || token === '') {
      throw new GatewayError('paymob', tokenRes.status, 'auth response has no token', tokenRes.body ?? tokenRes.text);
    }

    let res: JsonResponse;
    if (reference === undefined) {
      // GET transaction by id, auth token as a Bearer token. The docs page
      // https://developers.paymob.com/paymob-docs/developers/transaction-inquiry-apis/transaction-inquiry/by-transaction-id
      // shows no host or path. The path is confirmed in Paymob's official Postman collection,
      // request "Retreive Transaction With Transaction ID":
      // GET {{base_url}}/api/acceptance/transactions/{{transaction_id}}, auth Bearer {{auth_token}}
      // https://github.com/PaymobAccept/API-Postman-Collections/blob/main/Transaction%20Inquiry%20API.postman_collection.json
      res = await requestJson(
        'paymob',
        {
          method: 'GET',
          url: joinUrl(this.baseUrl, `/api/acceptance/transactions/${id}`),
          headers: { Authorization: `Bearer ${token}` }
        },
        this.client
      );
    } else {
      // POST inquiry by merchant_order_id (the special_reference). The docs page
      // https://developers.paymob.com/paymob-docs/developers/transaction-inquiry-apis/transaction-inquiry/by-order-id-or-reference
      // shows no host or path, puts `auth_token` in the body, and documents merchant_order_id.
      // The Postman collection (same URL as above, request "Retrieve Transaction With Order ID")
      // gives POST {{base_url}}/api/ecommerce/orders/transaction_inquiry with auth Bearer
      // {{auth_token}}. The token is sent both ways so either documented form is satisfied.
      res = await requestJson(
        'paymob',
        {
          method: 'POST',
          url: joinUrl(this.baseUrl, '/api/ecommerce/orders/transaction_inquiry'),
          headers: { Authorization: `Bearer ${token}` },
          body: { auth_token: token, merchant_order_id: reference }
        },
        this.client
      );
    }
    if (res.status < 200 || res.status >= 300) throw errorFrom(res);
    const tx = asRecord(res.body);
    if (tx === undefined) {
      throw new GatewayError('paymob', res.status, 'response is not a transaction object', res.body ?? res.text);
    }
    try {
      const record = this.toRecord(tx, true);
      // The inquiry by reference returns the last transaction of the order; make sure it is the
      // order that was asked for. A numeric id must come back as the same transaction.
      if (reference !== undefined) {
        if (record.reference !== undefined && record.reference !== reference) {
          throw new MalformedTransaction('returned transaction belongs to a different order');
        }
      } else if (record.id !== id) {
        throw new MalformedTransaction('returned transaction id differs from the requested id');
      }
      return record;
    } catch (err) {
      if (err instanceof MalformedTransaction) {
        throw new GatewayError('paymob', res.status, err.message, res.body ?? res.text);
      }
      throw err;
    }
  }

  /**
   * Verifies a "Transaction Processed" callback (POST with `?hmac=...` in the query string).
   *
   * Rule: HMAC-SHA512, keyed with the HMAC Secret, over the concatenation (no separator) of these
   * values of `obj`, in this order, with booleans as `true` / `false`; the result is lower-case
   * hex and is compared with the `hmac` query parameter:
   * amount_cents, created_at, currency, error_occured, has_parent_transaction, id, integration_id,
   * is_3d_secure, is_auth, is_capture, is_refunded, is_standalone_payment, is_voided, order.id,
   * owner, pending, source_data.pan, source_data.sub_type, source_data.type, success.
   * https://developers.paymob.com/paymob-docs/developers/webhook-callbacks-and-hmac/hmac/hmac-transaction-callback
   *
   * Only the POST (processed) callback is handled. The GET redirect callback uses `id` and
   * `order_id` as keys and carries its data in the query string; it is not supported here.
   *
   * Pass the query string in `request.query`. Paymob's page does not say how a null value is
   * written into the string, so a payload with a null or missing field in the list is refused.
   * Card-token callbacks use a different field list and are not handled.
   *
   * The returned record holds signed fields only: `reference` is not set (order.merchant_order_id
   * is not in the HMAC; get it from getPayment()) and testMode is the configured key's mode.
   * The signed values must have exact types (integers, booleans, strict date-time), because the
   * signed text has no separators.
   *
   * A valid webhook proves who sent it, not that it is fresh or unique: it can be replayed. Call
   * getPayment() before you fulfil an order, and make fulfilment idempotent on the transaction id.
   */
  verifyWebhook(request: WebhookRequest): PaymentRecord {
    if (this.hmacSecret === undefined) {
      throw new ConfigurationError('PaymobGateway: hmacSecret is required for verifyWebhook()');
    }
    const received = request.query?.hmac ?? getHeader(request.headers, 'hmac');
    if (received === undefined || received.trim() === '') {
      throw new WebhookVerificationError('paymob: missing hmac query parameter');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(bodyText(request.body));
    } catch {
      throw new WebhookVerificationError('paymob: webhook body is not valid JSON');
    }
    const root = asRecord(payload);
    const obj = asRecord(root?.obj);
    if (root === undefined || obj === undefined || root.type !== 'TRANSACTION') {
      throw new WebhookVerificationError('paymob: not a transaction processed callback');
    }
    const order = asRecord(obj.order);
    const source = asRecord(obj.source_data);
    // The signed text has no separators, so the types are checked strictly first. Otherwise a
    // value could be re-split across neighbours (amount 100 + "2024-..." against 1002024 + "-...")
    // or a string "true" could pass for the boolean true, with the signature still valid.
    const num = (name: string, value: unknown): string => {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new WebhookVerificationError(`paymob: ${name} must be a non-negative integer`);
      }
      return String(value);
    };
    const bool = (name: string, value: unknown): string => {
      if (typeof value !== 'boolean') throw new WebhookVerificationError(`paymob: ${name} must be a boolean`);
      return value ? 'true' : 'false';
    };
    const str = (name: string, value: unknown, pattern?: RegExp): string => {
      if (typeof value !== 'string' || (pattern !== undefined && !pattern.test(value))) {
        throw new WebhookVerificationError(`paymob: ${name} has an invalid value`);
      }
      return value;
    };
    const signed = [
      num('amount_cents', obj.amount_cents),
      str('created_at', obj.created_at, ISO_DATE_TIME),
      str('currency', obj.currency, /^[A-Z]{3}$/),
      bool('error_occured', obj.error_occured),
      bool('has_parent_transaction', obj.has_parent_transaction),
      num('id', obj.id),
      num('integration_id', obj.integration_id),
      bool('is_3d_secure', obj.is_3d_secure),
      bool('is_auth', obj.is_auth),
      bool('is_capture', obj.is_capture),
      bool('is_refunded', obj.is_refunded),
      bool('is_standalone_payment', obj.is_standalone_payment),
      bool('is_voided', obj.is_voided),
      num('order.id', order?.id),
      num('owner', obj.owner),
      bool('pending', obj.pending),
      str('source_data.pan', source?.pan),
      str('source_data.sub_type', source?.sub_type),
      str('source_data.type', source?.type),
      bool('success', obj.success)
    ].join('');
    const expected = createHmac('sha512', this.hmacSecret).update(signed, 'utf8').digest('hex');
    if (!safeEqual(expected, received.trim().toLowerCase())) {
      throw new WebhookVerificationError('paymob: hmac does not match');
    }
    try {
      // Only signed fields feed the record. `order.merchant_order_id` and `is_live` are not part
      // of the HMAC, so the reference is left out and testMode comes from the configured key.
      return this.toRecord(obj, false);
    } catch (err) {
      if (err instanceof MalformedTransaction) throw new WebhookVerificationError(`paymob: ${err.message}`);
      throw err;
    }
  }

  private toRecord(tx: Record<string, unknown>, fromApi: boolean): PaymentRecord {
    const rawId = tx.id;
    if (typeof rawId !== 'number' && typeof rawId !== 'string') throw new MalformedTransaction('transaction has no id');
    const amount = tx.amount_cents;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
      throw new MalformedTransaction('transaction has no integer amount_cents');
    }
    const currency = tx.currency;
    if (typeof currency !== 'string' || currency === '') throw new MalformedTransaction('transaction has no currency');
    const { status, gatewayStatus } = mapTransactionStatus(tx);
    const merchantOrderId = asRecord(tx.order)?.merchant_order_id;
    const record: PaymentRecord = {
      gateway: 'paymob',
      id: String(rawId),
      status,
      gatewayStatus,
      // amount_cents is already in minor units.
      amount,
      currency,
      testMode: fromApi && typeof tx.is_live === 'boolean' ? !tx.is_live : this.testMode,
      raw: tx
    };
    if (fromApi && typeof merchantOrderId === 'string' && merchantOrderId !== '') {
      record.reference = merchantOrderId;
    }
    return record;
  }
}

class MalformedTransaction extends Error {}

/** Strict ISO 8601 date-time, as in the documented sample ("2024-06-13T11:33:44.592345"). */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})?$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function mapTransactionStatus(tx: Record<string, unknown>): { status: PaymentStatus; gatewayStatus: string } {
  const flags = ['success', 'pending', 'is_voided', 'is_refunded']
    .filter((name) => typeof tx[name] === 'boolean')
    .map((name) => `${name}=${String(tx[name])}`);
  const gatewayStatus = flags.length > 0 ? flags.join(';') : 'unknown';
  let status: PaymentStatus = 'unknown';
  if (tx.is_voided === true) status = 'cancelled';
  else if (tx.is_refunded === true) status = 'refunded';
  else if (tx.pending === true) status = 'pending';
  else if (tx.success === true) status = tx.is_auth === true && tx.is_capture !== true ? 'pending' : 'paid';
  else if (tx.success === false && tx.pending === false) status = 'failed';
  return { status, gatewayStatus };
}

/** Builds a GatewayError from a non-2xx response. Paymob errors carry `detail` or `message`. */
function errorFrom(res: JsonResponse): GatewayError {
  const body = asRecord(res.body);
  const detail = body?.detail ?? body?.message ?? body?.error;
  const message =
    typeof detail === 'string' && detail !== ''
      ? detail
      : body !== undefined
        ? JSON.stringify(body).slice(0, 300)
        : res.text.trim().slice(0, 300) || `HTTP ${res.status}`;
  return new GatewayError('paymob', res.status, `${message} (HTTP ${res.status})`, res.body ?? res.text);
}
