import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ConfigurationError,
  GatewayError,
  PaymentInputError,
  WebhookVerificationError
} from '../src/errors.js';
import { MoyasarGateway } from '../src/gateways/moyasar.js';

interface Call {
  url: string;
  init: RequestInit;
}

function mockFetch(status: number, body: unknown): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: impl as typeof fetch, calls };
}

function failingFetch(): typeof fetch {
  return (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
}

const TEST_KEY = 'sk_test_abc123';
const BASIC = `Basic ${Buffer.from(`${TEST_KEY}:`).toString('base64')}`;
const INVOICE_ID = '2f0e8c1c-7a32-4b3a-9d3e-111111111111';

// Shaped like the invoice object in https://docs.moyasar.com/api/invoices/01-create-invoice
function invoiceFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: INVOICE_ID,
    status: 'initiated',
    amount: 19900,
    currency: 'SAR',
    description: 'Order 1001',
    amount_format: '199.00 SAR',
    url: `https://checkout.moyasar.com/invoices/${INVOICE_ID}`,
    callback_url: null,
    success_url: null,
    back_url: null,
    expired_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    payments: [],
    metadata: {},
    ...overrides
  };
}

function gateway(f: typeof fetch, extra: { webhookSecret?: string } = {}): MoyasarGateway {
  return new MoyasarGateway({ secretKey: TEST_KEY, fetch: f, ...extra });
}

const baseInput = { amount: 19900, currency: 'SAR', description: 'Order 1001' };

test('constructor: blank or missing key throws ConfigurationError', () => {
  assert.throws(() => new MoyasarGateway({ secretKey: '' }), ConfigurationError);
  assert.throws(() => new MoyasarGateway({ secretKey: '   ' }), ConfigurationError);
  assert.throws(() => new MoyasarGateway({} as never), ConfigurationError);
});

test('constructor: key without sk_test_/sk_live_ prefix throws', () => {
  assert.throws(() => new MoyasarGateway({ secretKey: 'pk_test_abc' }), ConfigurationError);
});

test('constructor: testMode follows the key prefix', () => {
  assert.equal(new MoyasarGateway({ secretKey: 'sk_test_x' }).testMode, true);
  assert.equal(new MoyasarGateway({ secretKey: 'sk_live_x' }).testMode, false);
  assert.equal(new MoyasarGateway({ secretKey: 'sk_live_x' }).id, 'moyasar');
});

test('createPaymentLink: sends POST /v1/invoices with Basic auth and minor-unit amount', async () => {
  const m = mockFetch(201, invoiceFixture());
  const link = await gateway(m.fetch).createPaymentLink(baseInput);
  assert.equal(m.calls.length, 1);
  const call = m.calls[0]!;
  assert.equal(call.url, 'https://api.moyasar.com/v1/invoices');
  assert.equal(call.init.method, 'POST');
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, BASIC);
  assert.equal(headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(String(call.init.body)), {
    amount: 19900,
    currency: 'SAR',
    description: 'Order 1001'
  });
  assert.equal(link.gateway, 'moyasar');
  assert.equal(link.id, INVOICE_ID);
  assert.equal(link.url, `https://checkout.moyasar.com/invoices/${INVOICE_ID}`);
  assert.equal(link.amount, 19900);
  assert.equal(link.currency, 'SAR');
  assert.equal(link.status, 'pending');
  assert.equal(link.gatewayStatus, 'initiated');
  assert.equal(link.testMode, true);
  assert.deepEqual(link.raw, invoiceFixture());
});

test('createPaymentLink: KWD 3-decimal amount is sent as minor units unchanged', async () => {
  const m = mockFetch(201, invoiceFixture({ amount: 1000, currency: 'KWD' }));
  const link = await gateway(m.fetch).createPaymentLink({ amount: 1000, currency: 'KWD', description: 'x' });
  const sent = JSON.parse(String(m.calls[0]!.init.body)) as Record<string, unknown>;
  assert.equal(sent.amount, 1000);
  assert.equal(sent.currency, 'KWD');
  assert.equal(link.currency, 'KWD');
});

test('createPaymentLink: maps returnUrl, webhookUrl, reference, customer and metadata', async () => {
  const m = mockFetch(201, invoiceFixture());
  await gateway(m.fetch).createPaymentLink({
    ...baseInput,
    returnUrl: 'https://shop.example/thanks',
    webhookUrl: 'https://shop.example/hook',
    reference: 'ORD-1001',
    customer: { name: 'Sara', email: 'sara@example.com', phone: '+966500000000' },
    metadata: { plan: 'pro' }
  });
  const sent = JSON.parse(String(m.calls[0]!.init.body)) as Record<string, unknown>;
  assert.equal(sent.success_url, 'https://shop.example/thanks');
  assert.equal(sent.callback_url, 'https://shop.example/hook');
  assert.equal('phone' in sent, false);
  assert.deepEqual(sent.metadata, {
    plan: 'pro',
    reference: 'ORD-1001',
    customer_name: 'Sara',
    customer_email: 'sara@example.com',
    customer_phone: '+966500000000'
  });
});

test('createPaymentLink: no placeholder customer data is invented', async () => {
  const m = mockFetch(201, invoiceFixture());
  await gateway(m.fetch).createPaymentLink(baseInput);
  const sent = JSON.parse(String(m.calls[0]!.init.body)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(sent).sort(), ['amount', 'currency', 'description']);
});

test('createPaymentLink: custom baseUrl is used', async () => {
  const m = mockFetch(201, invoiceFixture());
  const g = new MoyasarGateway({ secretKey: TEST_KEY, fetch: m.fetch, baseUrl: 'https://proxy.example/v1/' });
  await g.createPaymentLink(baseInput);
  assert.equal(m.calls[0]!.url, 'https://proxy.example/v1/invoices');
});

test('createPaymentLink: unsupported currency is refused before any request', async () => {
  const m = mockFetch(201, invoiceFixture());
  await assert.rejects(
    gateway(m.fetch).createPaymentLink({ amount: 1000, currency: 'EGP', description: 'x' }),
    PaymentInputError
  );
  assert.equal(m.calls.length, 0);
});

test('createPaymentLink: invalid input is refused', async () => {
  const m = mockFetch(201, invoiceFixture());
  await assert.rejects(gateway(m.fetch).createPaymentLink({ ...baseInput, amount: 0 }), PaymentInputError);
  await assert.rejects(gateway(m.fetch).createPaymentLink({ ...baseInput, description: ' ' }), PaymentInputError);
  assert.equal(m.calls.length, 0);
});

test('createPaymentLink: amount below the documented minimum of 100 is refused', async () => {
  const m = mockFetch(201, invoiceFixture());
  await assert.rejects(gateway(m.fetch).createPaymentLink({ ...baseInput, amount: 99 }), PaymentInputError);
  assert.equal(m.calls.length, 0);
});

test('createPaymentLink: 401 becomes GatewayError with status and message', async () => {
  const m = mockFetch(401, { type: 'authentication_error', message: 'Invalid authorization credentials', errors: null });
  await assert.rejects(gateway(m.fetch).createPaymentLink(baseInput), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.status, 401);
    assert.equal(err.gateway, 'moyasar');
    assert.match(err.message, /Invalid authorization credentials/);
    return true;
  });
});

test('createPaymentLink: 400 validation errors are listed by field', async () => {
  const m = mockFetch(400, { type: 'invalid_request', message: null, errors: { amount: ['must be >= 100'] } });
  await assert.rejects(gateway(m.fetch).createPaymentLink(baseInput), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.status, 400);
    assert.match(err.message, /amount: must be >= 100/);
    return true;
  });
});

test('createPaymentLink: 500 becomes GatewayError', async () => {
  const m = mockFetch(500, { message: 'Server error' });
  await assert.rejects(gateway(m.fetch).createPaymentLink(baseInput), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.status, 500);
    return true;
  });
});

test('createPaymentLink: network error gives GatewayError status 0', async () => {
  await assert.rejects(gateway(failingFetch()).createPaymentLink(baseInput), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.status, 0);
    return true;
  });
});

test('createPaymentLink: a 201 without url is a GatewayError, not a fake link', async () => {
  const m = mockFetch(201, { id: INVOICE_ID, status: 'initiated' });
  await assert.rejects(gateway(m.fetch).createPaymentLink(baseInput), GatewayError);
});

test('getPayment: GET /v1/invoices/:id with Basic auth and mapped record', async () => {
  const m = mockFetch(200, invoiceFixture({ status: 'paid', metadata: { reference: 'ORD-1001' } }));
  const record = await gateway(m.fetch).getPayment(INVOICE_ID);
  const call = m.calls[0]!;
  assert.equal(call.url, `https://api.moyasar.com/v1/invoices/${INVOICE_ID}`);
  assert.equal(call.init.method, 'GET');
  assert.equal((call.init.headers as Record<string, string>).Authorization, BASIC);
  assert.equal(call.init.body, undefined);
  assert.equal(record.gateway, 'moyasar');
  assert.equal(record.id, INVOICE_ID);
  assert.equal(record.status, 'paid');
  assert.equal(record.gatewayStatus, 'paid');
  assert.equal(record.amount, 19900);
  assert.equal(record.currency, 'SAR');
  assert.equal(record.reference, 'ORD-1001');
  assert.equal(record.testMode, true);
});

test('getPayment: maps every documented invoice status', async () => {
  const expected: Record<string, string> = {
    initiated: 'pending',
    on_hold: 'pending',
    paid: 'paid',
    failed: 'failed',
    expired: 'expired',
    canceled: 'cancelled',
    voided: 'cancelled',
    refunded: 'refunded'
  };
  for (const [gatewayStatus, status] of Object.entries(expected)) {
    const m = mockFetch(200, invoiceFixture({ status: gatewayStatus }));
    const record = await gateway(m.fetch).getPayment(INVOICE_ID);
    assert.equal(record.status, status, gatewayStatus);
    assert.equal(record.gatewayStatus, gatewayStatus);
  }
});

test('getPayment: unknown status maps to unknown and keeps the raw value', async () => {
  const m = mockFetch(200, invoiceFixture({ status: 'something_new' }));
  const record = await gateway(m.fetch).getPayment(INVOICE_ID);
  assert.equal(record.status, 'unknown');
  assert.equal(record.gatewayStatus, 'something_new');
});

test('getPayment: an invoice without a currency is a GatewayError', async () => {
  const m = mockFetch(200, invoiceFixture({ currency: undefined }));
  await assert.rejects(gateway(m.fetch).getPayment(INVOICE_ID), GatewayError);
});

test('getPayment: 404 becomes GatewayError, blank id is refused', async () => {
  const m = mockFetch(404, { type: 'not_found', message: 'The referenced record was not found' });
  await assert.rejects(gateway(m.fetch).getPayment(INVOICE_ID), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.status, 404);
    return true;
  });
  await assert.rejects(gateway(m.fetch).getPayment(' '), PaymentInputError);
});

// Shaped like https://docs.moyasar.com/docs/api/other/webhooks/webhook-reference.md
function webhookBody(overrides: Record<string, unknown> = {}, data: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 'evt-1',
    type: 'payment_paid',
    created_at: '2026-01-01T00:00:00.000Z',
    secret_token: 'whsec-123',
    account_name: 'Shop',
    live: false,
    data: {
      id: 'pay-1',
      status: 'paid',
      amount: 19900,
      currency: 'SAR',
      invoice_id: INVOICE_ID,
      metadata: { reference: 'ORD-1001' },
      ...data
    },
    ...overrides
  });
}

test('verifyWebhook: matching secret_token returns the payment record', () => {
  const g = gateway(mockFetch(200, {}).fetch, { webhookSecret: 'whsec-123' });
  const record = g.verifyWebhook({ body: webhookBody(), headers: {} });
  assert.equal(record.gateway, 'moyasar');
  assert.equal(record.id, INVOICE_ID);
  assert.equal(record.status, 'paid');
  assert.equal(record.gatewayStatus, 'paid');
  assert.equal(record.amount, 19900);
  assert.equal(record.currency, 'SAR');
  assert.equal(record.reference, 'ORD-1001');
  assert.equal(record.testMode, true);
  assert.equal(JSON.stringify(record.raw).includes('whsec-123'), false);
});

test('verifyWebhook: accepts a Uint8Array body; a live key accepts live events', () => {
  const g = new MoyasarGateway({ secretKey: 'sk_live_x', webhookSecret: 'whsec-123' });
  const record = g.verifyWebhook({ body: new TextEncoder().encode(webhookBody({ live: true })), headers: {} });
  assert.equal(record.testMode, false);
});

test('verifyWebhook: a live event is refused by a test-key gateway', () => {
  const g = gateway(mockFetch(200, {}).fetch, { webhookSecret: 'whsec-123' });
  assert.throws(() => g.verifyWebhook({ body: webhookBody({ live: true }), headers: {} }), WebhookVerificationError);
});

test('verifyWebhook: a test event is refused by a live-key gateway', () => {
  const g = new MoyasarGateway({ secretKey: 'sk_live_x', webhookSecret: 'whsec-123' });
  assert.throws(() => g.verifyWebhook({ body: webhookBody({ live: false }), headers: {} }), WebhookVerificationError);
});

test('verifyWebhook: payment id is used when there is no invoice_id; statuses map', () => {
  const g = gateway(mockFetch(200, {}).fetch, { webhookSecret: 'whsec-123' });
  const record = g.verifyWebhook({
    body: webhookBody({ type: 'payment_authorized' }, { invoice_id: undefined, status: 'authorized' }),
    headers: {}
  });
  assert.equal(record.id, 'pay-1');
  assert.equal(record.status, 'pending');
  const captured = g.verifyWebhook({ body: webhookBody({}, { status: 'captured' }), headers: {} });
  assert.equal(captured.status, 'paid');
});

test('verifyWebhook: wrong secret_token fails', () => {
  const g = gateway(mockFetch(200, {}).fetch, { webhookSecret: 'whsec-123' });
  assert.throws(
    () => g.verifyWebhook({ body: webhookBody({ secret_token: 'whsec-124' }), headers: {} }),
    WebhookVerificationError
  );
});

test('verifyWebhook: missing secret_token fails', () => {
  const g = gateway(mockFetch(200, {}).fetch, { webhookSecret: 'whsec-123' });
  assert.throws(
    () => g.verifyWebhook({ body: webhookBody({ secret_token: undefined }), headers: {} }),
    WebhookVerificationError
  );
});

test('verifyWebhook: a body that is not JSON fails', () => {
  const g = gateway(mockFetch(200, {}).fetch, { webhookSecret: 'whsec-123' });
  assert.throws(() => g.verifyWebhook({ body: 'not json', headers: {} }), WebhookVerificationError);
});

test('verifyWebhook: non-payment events fail even with a valid token', () => {
  const g = gateway(mockFetch(200, {}).fetch, { webhookSecret: 'whsec-123' });
  assert.throws(
    () => g.verifyWebhook({ body: webhookBody({ type: 'webhook_verification', data: { verification_code: '123456' } }), headers: {} }),
    WebhookVerificationError
  );
  assert.throws(
    () => g.verifyWebhook({ body: webhookBody({ type: 'card_auth_failed' }), headers: {} }),
    WebhookVerificationError
  );
});

test('verifyWebhook: a payment without an integer amount fails', () => {
  const g = gateway(mockFetch(200, {}).fetch, { webhookSecret: 'whsec-123' });
  assert.throws(() => g.verifyWebhook({ body: webhookBody({}, { amount: '199.00' }), headers: {} }), WebhookVerificationError);
});

test('verifyWebhook: without webhookSecret it throws ConfigurationError', () => {
  const g = gateway(mockFetch(200, {}).fetch);
  assert.throws(() => g.verifyWebhook({ body: webhookBody(), headers: {} }), ConfigurationError);
});
