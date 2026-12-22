export type GatewayId = 'moyasar' | 'tap' | 'paymob';

export interface Customer {
  name: string;
  email?: string;
  /** E.164 phone number, for example "+966500000000". */
  phone?: string;
}

export interface CreatePaymentLinkInput {
  /**
   * Amount in the currency's minor unit, as a positive integer: halalas for SAR (19900 = 199.00 SAR),
   * fils for KWD (1500 = 1.500 KWD). See currencyDecimals().
   */
  amount: number;
  /** ISO 4217 code, for example "SAR". */
  currency: string;
  description: string;
  customer?: Customer;
  /** Your own order or invoice id. Sent to the gateway where it has a field for it. */
  reference?: string;
  /** Where the gateway sends the customer after the payment page. */
  returnUrl?: string;
  /** Where the gateway sends server-to-server notifications, for gateways that take it per request. */
  webhookUrl?: string;
  /** Extra key/value pairs stored with the payment where the gateway supports metadata. */
  metadata?: Record<string, string>;
}

/**
 * Common payment states. Each gateway maps its own statuses to these; the gateway's own value is
 * kept in `gatewayStatus`.
 */
export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'expired' | 'cancelled' | 'refunded' | 'unknown';

export interface PaymentLink {
  gateway: GatewayId;
  /** The gateway's id for what was created (invoice, charge or intention). Pass it to getPayment(). */
  id: string;
  /** The checkout page to send the customer to. */
  url: string;
  /** Minor units, as given. */
  amount: number;
  currency: string;
  status: PaymentStatus;
  gatewayStatus: string;
  /** True when the key used is a test key. */
  testMode: boolean;
  /** The gateway's response body, unchanged. */
  raw: unknown;
}

export interface PaymentRecord {
  gateway: GatewayId;
  id: string;
  status: PaymentStatus;
  gatewayStatus: string;
  /** Minor units. */
  amount: number;
  currency: string;
  /** Your reference, when the gateway returns it. */
  reference?: string;
  testMode: boolean;
  raw: unknown;
}

export interface WebhookRequest {
  /** The raw request body exactly as received. Do not parse and re-serialize it first. */
  body: string | Uint8Array;
  /** Request headers. Names are matched without regard to case. */
  headers: Record<string, string | string[] | undefined>;
  /** Query string parameters, for gateways that sign the query string. */
  query?: Record<string, string | undefined>;
}

export interface PaymentGateway {
  readonly id: GatewayId;
  readonly testMode: boolean;
  createPaymentLink(input: CreatePaymentLinkInput): Promise<PaymentLink>;
  /** Reads the current state from the gateway. Use this before you ship an order. */
  getPayment(id: string): Promise<PaymentRecord>;
  /**
   * Checks the notification's signature or shared secret and returns the payment it reports.
   * Throws WebhookVerificationError when the check fails.
   */
  verifyWebhook(request: WebhookRequest): PaymentRecord;
}

export interface ClientOptions {
  /** fetch implementation. Default: the global fetch. */
  fetch?: typeof fetch;
  /** Timeout of each request, in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** API base URL override, for tests or proxies. Default: the gateway's documented URL. */
  baseUrl?: string;
}
