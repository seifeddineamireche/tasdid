import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PaymobGateway } from '../src/gateways/paymob.js';
import type { PaymobOptions } from '../src/gateways/paymob.js';
import { ConfigurationError, GatewayError, PaymentInputError, WebhookVerificationError } from '../src/errors.js';

interface Call {
  url: string;
  init: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fetch that answers with the given responses in order and records every call. */
function mockFetch(...responses: Array<Response | Error>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...responses];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = queue.shift();
    if (next === undefined) throw new Error('mock fetch: no response queued');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch: fn as unknown as typeof fetch, calls };
}

const SECRET = 'egy_sk_test_abc123';
const PUBLIC = 'egy_pk_test_def456';
const HMAC_SECRET = 'hmac-secret-for-tests';

function options(extra: Partial<PaymobOptions> = {}): PaymobOptions {
  return { secretKey: SECRET, publicKey: PUBLIC, integrationIds: [4097558], hmacSecret: HMAC_SECRET, apiKey: 'api-key-1', ...extra };
}

const intention = {
  id: 'pi_test_1',
  intention_order_id: 217503754,
  client_secret: 'egy_csk_test_xyz',
  status: 'intended',
  confirmed: false,
  special_reference: 'INV-1'
};

const customer = { name: 'Mona Hassan', phone: '+201000000000', email: 'mona@example.com' };

function sentBody(call: Call | undefined): Record<string, unknown> {
  assert.ok(call, 'a request was sent');
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

function headerOf(call: Call | undefined, name: string): string | undefined {
  assert.ok(call, 'a request was sent');
  return (call.init.headers as Record<string, string>)[name];
}

/** Transaction shaped like the sample of the documented HMAC page. */
function transaction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 192036465,
    pending: false,
    amount_cents: 100000,
    success: true,
    is_auth: false,
    is_capture: false,
    is_standalone_payment: true,
    is_voided: false,
    is_refunded: false,
    is_3d_secure: true,
    integration_id: 4097558,
    has_parent_transaction: false,
    order: { id: 217503754, merchant_order_id: 'INV-1' },
    created_at: '2024-06-13T11:33:44.592345',
    currency: 'EGP',
    error_occured: false,
    owner: 302852,
    is_live: false,
    source_data: { pan: '2346', type: 'card', sub_type: 'MasterCard' },
    ...overrides
  };
}

/** The documented concatenation, written out independently of the implementation. */
function signedString(obj: Record<string, unknown>): string {
  const order = obj.order as Record<string, unknown>;
  const source = obj.source_data as Record<string, unknown>;
  return [
    obj.amount_cents, obj.created_at, obj.currency, obj.error_occured, obj.has_parent_transaction,
    obj.id, obj.integration_id, obj.is_3d_secure, obj.is_auth, obj.is_capture, obj.is_refunded,
    obj.is_standalone_payment, obj.is_voided, order.id, obj.owner, obj.pending,
    source.pan, source.sub_type, source.type, obj.success
  ].map(String).join('');
}

function sign(obj: Record<string, unknown>, secret = HMAC_SECRET): string {
  return createHmac('sha512', secret).update(signedString(obj)).digest('hex');
}

function webhook(obj: Record<string, unknown>, hmac: string | undefined) {
  const body = JSON.stringify({ type: 'TRANSACTION', obj, issuer_bank: null, transaction_processed_callback_responses: '' });
  return { body, headers: {}, query: hmac === undefined ? {} : { hmac } };
}

describe('PaymobGateway constructor', () => {
  it('requires secretKey, publicKey and integration ids', () => {
    assert.throws(() => new PaymobGateway(options({ secretKey: ' ' })), ConfigurationError);
    assert.throws(() => new PaymobGateway(options({ publicKey: '' })), ConfigurationError);
    assert.throws(() => new PaymobGateway(options({ integrationIds: [] })), ConfigurationError);
    assert.throws(() => new PaymobGateway(options({ integrationIds: [0] })), ConfigurationError);
  });

  it('detects test and live mode from the key', () => {
    assert.equal(new PaymobGateway(options()).testMode, true);
    const live = new PaymobGateway(options({ secretKey: 'egy_sk_live_abc', publicKey: 'egy_pk_live_def' }));
    assert.equal(live.testMode, false);
  });

  it('refuses a test secret key with a live public key, and the reverse', () => {
    assert.throws(() => new PaymobGateway(options({ publicKey: 'egy_pk_live_def' })), ConfigurationError);
    assert.throws(() => new PaymobGateway(options({ secretKey: 'egy_sk_live_abc' })), ConfigurationError);
  });
});

describe('createPaymentLink', () => {
  it('posts the intention and builds the Unified Checkout URL', async () => {
    const { fetch, calls } = mockFetch(jsonResponse(intention, 201));
    const gateway = new PaymobGateway(options({ fetch }));
    const link = await gateway.createPaymentLink({
      amount: 19900,
      currency: 'EGP',
      description: 'Order 1',
      customer,
      reference: 'INV-1',
      returnUrl: 'https://shop.example/thanks',
      webhookUrl: 'https://shop.example/hooks/paymob',
      metadata: { cart: 'c1' }
    });
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call?.url, 'https://accept.paymob.com/v1/intention/');
    assert.equal(call?.init.method, 'POST');
    assert.equal(headerOf(call, 'Authorization'), `Token ${SECRET}`);
    assert.deepEqual(sentBody(call), {
      amount: 19900,
      currency: 'EGP',
      payment_methods: [4097558],
      items: [{ name: 'Order 1', amount: 19900 }],
      billing_data: { phone_number: '+201000000000', first_name: 'Mona', last_name: 'Hassan', email: 'mona@example.com' },
      special_reference: 'INV-1',
      redirection_url: 'https://shop.example/thanks',
      notification_url: 'https://shop.example/hooks/paymob',
      extras: { cart: 'c1' }
    });
    assert.equal(link.gateway, 'paymob');
    assert.equal(link.id, 'ref:INV-1');
    assert.equal(
      link.url,
      'https://accept.paymob.com/unifiedcheckout/?publicKey=egy_pk_test_def456&clientSecret=egy_csk_test_xyz'
    );
    assert.equal(link.amount, 19900);
    assert.equal(link.status, 'pending');
    assert.equal(link.gatewayStatus, 'intended');
    assert.equal(link.testMode, true);
    assert.deepEqual(link.raw, intention);
  });

  it('sends minor units unchanged for a 3-decimal currency', async () => {
    const { fetch, calls } = mockFetch(jsonResponse(intention, 201));
    const gateway = new PaymobGateway(options({ fetch }));
    await gateway.createPaymentLink({ amount: 1500, currency: 'OMR', description: 'x', customer, reference: 'R' });
    const body = sentBody(calls[0]);
    assert.equal(body.amount, 1500);
    assert.deepEqual(body.items, [{ name: 'x', amount: 1500 }]);
  });

  it('generates a special_reference when none is given and uses the baseUrl option', async () => {
    const { fetch, calls } = mockFetch(jsonResponse(intention, 201));
    const gateway = new PaymobGateway(options({ fetch, baseUrl: 'https://ksa.paymob.com/' }));
    const link = await gateway.createPaymentLink({ amount: 100, currency: 'SAR', description: 'x', customer });
    assert.equal(calls[0]?.url, 'https://ksa.paymob.com/v1/intention/');
    const sent = sentBody(calls[0]).special_reference;
    assert.equal(typeof sent, 'string');
    assert.equal(link.id, `ref:${String(sent)}`);
    assert.match(link.url, /^https:\/\/ksa\.paymob\.com\/unifiedcheckout\//);
  });

  it('omits last_name and email when the input has none, and never sends placeholders', async () => {
    const { fetch, calls } = mockFetch(jsonResponse(intention, 201));
    const gateway = new PaymobGateway(options({ fetch }));
    await gateway.createPaymentLink({
      amount: 100, currency: 'EGP', description: 'x', customer: { name: 'Mona', phone: '+201000000000' }
    });
    assert.deepEqual(sentBody(calls[0]).billing_data, { phone_number: '+201000000000', first_name: 'Mona' });
  });

  it('throws PaymentInputError naming customer.phone when it is missing', async () => {
    const { fetch, calls } = mockFetch();
    const gateway = new PaymobGateway(options({ fetch }));
    await assert.rejects(
      gateway.createPaymentLink({ amount: 100, currency: 'EGP', description: 'x', customer: { name: 'Mona' } }),
      (err: unknown) => err instanceof PaymentInputError && err.issues.some((i) => i.includes('customer.phone'))
    );
    await assert.rejects(
      gateway.createPaymentLink({ amount: 100, currency: 'EGP', description: 'x' }),
      (err: unknown) => err instanceof PaymentInputError && err.issues.some((i) => i.includes('customer.phone'))
    );
    assert.equal(calls.length, 0);
  });

  it('refuses invalid input and unsupported currencies before any request', async () => {
    const { fetch, calls } = mockFetch();
    const gateway = new PaymobGateway(options({ fetch }));
    await assert.rejects(
      gateway.createPaymentLink({ amount: 0, currency: 'EGP', description: 'x', customer }),
      PaymentInputError
    );
    await assert.rejects(
      gateway.createPaymentLink({ amount: 100, currency: 'JPY', description: 'x', customer }),
      PaymentInputError
    );
    await assert.rejects(
      gateway.createPaymentLink({ amount: 100, currency: 'KWD', description: 'x', customer }),
      (err: unknown) => err instanceof PaymentInputError && err.issues.some((i) => i.includes('KWD'))
    );
    assert.equal(calls.length, 0);
  });

  it('throws GatewayError with status and message on a 4xx answer', async () => {
    const { fetch } = mockFetch(jsonResponse({ detail: 'integration id not found' }, 404));
    const gateway = new PaymobGateway(options({ fetch }));
    await assert.rejects(
      gateway.createPaymentLink({ amount: 100, currency: 'EGP', description: 'x', customer }),
      (err: unknown) =>
        err instanceof GatewayError && err.status === 404 && err.message.includes('integration id not found')
    );
  });

  it('throws GatewayError on a 5xx answer with a non-JSON body', async () => {
    const { fetch } = mockFetch(new Response('Bad gateway', { status: 502 }));
    const gateway = new PaymobGateway(options({ fetch }));
    await assert.rejects(
      gateway.createPaymentLink({ amount: 100, currency: 'EGP', description: 'x', customer }),
      (err: unknown) => err instanceof GatewayError && err.status === 502 && err.message.includes('Bad gateway')
    );
  });

  it('throws GatewayError with status 0 on a network error', async () => {
    const { fetch } = mockFetch(new Error('connection refused'));
    const gateway = new PaymobGateway(options({ fetch }));
    await assert.rejects(
      gateway.createPaymentLink({ amount: 100, currency: 'EGP', description: 'x', customer }),
      (err: unknown) => err instanceof GatewayError && err.status === 0
    );
  });

  it('throws GatewayError when a 2xx answer has no client_secret', async () => {
    const { fetch } = mockFetch(jsonResponse({ id: 'pi_1' }, 201));
    const gateway = new PaymobGateway(options({ fetch }));
    await assert.rejects(
      gateway.createPaymentLink({ amount: 100, currency: 'EGP', description: 'x', customer }),
      (err: unknown) => err instanceof GatewayError && err.message.includes('client_secret')
    );
  });
});

describe('getPayment', () => {
  it('reads a transaction by id with an auth token', async () => {
    const { fetch, calls } = mockFetch(jsonResponse({ token: 'tok-1' }, 201), jsonResponse(transaction()));
    const gateway = new PaymobGateway(options({ fetch }));
    const record = await gateway.getPayment('192036465');
    assert.equal(calls[0]?.url, 'https://accept.paymob.com/api/auth/tokens');
    assert.equal(calls[0]?.init.method, 'POST');
    assert.deepEqual(sentBody(calls[0]), { api_key: 'api-key-1' });
    assert.equal(calls[1]?.url, 'https://accept.paymob.com/api/acceptance/transactions/192036465');
    assert.equal(calls[1]?.init.method, 'GET');
    assert.equal(headerOf(calls[1], 'Authorization'), 'Bearer tok-1');
    assert.equal(record.id, '192036465');
    assert.equal(record.status, 'paid');
    assert.equal(record.gatewayStatus, 'success=true;pending=false;is_voided=false;is_refunded=false');
    assert.equal(record.amount, 100000);
    assert.equal(record.currency, 'EGP');
    assert.equal(record.reference, 'INV-1');
    assert.equal(record.testMode, true);
  });

  it('reads the last transaction of an order by its reference', async () => {
    const { fetch, calls } = mockFetch(jsonResponse({ token: 'tok-1' }, 201), jsonResponse(transaction()));
    const gateway = new PaymobGateway(options({ fetch }));
    const record = await gateway.getPayment('ref:INV-1');
    assert.equal(calls[1]?.url, 'https://accept.paymob.com/api/ecommerce/orders/transaction_inquiry');
    assert.equal(calls[1]?.init.method, 'POST');
    assert.equal(headerOf(calls[1], 'Authorization'), 'Bearer tok-1');
    assert.deepEqual(sentBody(calls[1]), { auth_token: 'tok-1', merchant_order_id: 'INV-1' });
    assert.equal(record.status, 'paid');
  });

  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['pending', { success: false, pending: true }, 'pending'],
    ['authorized and not captured', { success: true, is_auth: true, is_capture: false }, 'pending'],
    ['captured authorization', { success: true, is_auth: true, is_capture: true }, 'paid'],
    ['failed', { success: false, pending: false, error_occured: true }, 'failed'],
    ['voided', { is_voided: true }, 'cancelled'],
    ['refunded', { is_refunded: true }, 'refunded'],
    ['no flags', { success: undefined, pending: undefined }, 'unknown']
  ];
  for (const [name, overrides, expected] of cases) {
    it(`maps ${name} to ${expected}`, async () => {
      const { fetch } = mockFetch(jsonResponse({ token: 't' }), jsonResponse(transaction({ id: 1, ...overrides })));
      const gateway = new PaymobGateway(options({ fetch }));
      assert.equal((await gateway.getPayment('1')).status, expected);
    });
  }

  it('refuses a transaction of another order or another id', async () => {
    const other = mockFetch(jsonResponse({ token: 't' }), jsonResponse(transaction({ order: { id: 5, merchant_order_id: 'OTHER' } })));
    await assert.rejects(
      new PaymobGateway(options({ fetch: other.fetch })).getPayment('ref:INV-1'),
      (err: unknown) => err instanceof GatewayError && err.message.includes('different order')
    );
    const wrongId = mockFetch(jsonResponse({ token: 't' }), jsonResponse(transaction()));
    await assert.rejects(
      new PaymobGateway(options({ fetch: wrongId.fetch })).getPayment('777'),
      (err: unknown) => err instanceof GatewayError && err.message.includes('id differs')
    );
  });

  it('needs apiKey and a valid id', async () => {
    const { fetch, calls } = mockFetch();
    await assert.rejects(new PaymobGateway(options({ fetch, apiKey: undefined })).getPayment('1'), ConfigurationError);
    await assert.rejects(new PaymobGateway(options({ fetch })).getPayment('pi_test_1'), PaymentInputError);
    assert.equal(calls.length, 0);
  });

  it('throws GatewayError on a 404 and when the token request fails', async () => {
    const notFound = mockFetch(jsonResponse({ token: 't' }), jsonResponse({ detail: 'Not found.' }, 404));
    await assert.rejects(
      new PaymobGateway(options({ fetch: notFound.fetch })).getPayment('9'),
      (err: unknown) => err instanceof GatewayError && err.status === 404 && err.message.includes('Not found.')
    );
    const badKey = mockFetch(jsonResponse({ detail: 'invalid api key' }, 401));
    await assert.rejects(
      new PaymobGateway(options({ fetch: badKey.fetch })).getPayment('9'),
      (err: unknown) => err instanceof GatewayError && err.status === 401
    );
    const down = mockFetch(new Error('offline'));
    await assert.rejects(
      new PaymobGateway(options({ fetch: down.fetch })).getPayment('9'),
      (err: unknown) => err instanceof GatewayError && err.status === 0
    );
  });
});

describe('verifyWebhook', () => {
  const gateway = new PaymobGateway(options());

  it('accepts a valid hmac and returns the payment', () => {
    const obj = transaction();
    const record = gateway.verifyWebhook(webhook(obj, sign(obj)));
    assert.equal(record.id, '192036465');
    assert.equal(record.status, 'paid');
    assert.equal(record.amount, 100000);
    assert.equal(record.currency, 'EGP');
    assert.equal(record.reference, undefined);
  });

  it('ignores unsigned is_live and merchant_order_id', () => {
    const obj = transaction({ is_live: true });
    const record = gateway.verifyWebhook(webhook(obj, sign(obj)));
    assert.equal(record.testMode, true);
    assert.equal(record.reference, undefined);
  });

  it('refuses a re-split of adjacent values with a still valid signature', () => {
    // Signed text of amount 100 + created_at "2024-..." equals amount 1002024 + created_at "-...".
    const real = transaction({ amount_cents: 100, created_at: '2024-06-13T11:33:44.592345' });
    const hmac = sign(real);
    const forged = transaction({ amount_cents: 1002024, created_at: '-06-13T11:33:44.592345' });
    assert.equal(signedString(forged), signedString(real));
    assert.throws(() => gateway.verifyWebhook(webhook(forged, hmac)), WebhookVerificationError);
  });

  it('refuses the string "true" for a boolean, so a voided transaction cannot become paid', () => {
    const real = transaction({ is_voided: true });
    const hmac = sign(real);
    const forged = transaction({ is_voided: 'true' });
    assert.equal(signedString(forged), signedString(real));
    assert.throws(() => gateway.verifyWebhook(webhook(forged, hmac)), WebhookVerificationError);
    assert.equal(gateway.verifyWebhook(webhook(real, hmac)).status, 'cancelled');
  });

  it('refuses numeric strings, bad dates and bad currencies', () => {
    for (const bad of [
      { amount_cents: '100000' },
      { id: '192036465' },
      { owner: '302852' },
      { order: { id: '217503754', merchant_order_id: 'INV-1' } },
      { created_at: '13/06/2024' },
      { currency: 'egp' },
      { amount_cents: -5 },
      { amount_cents: 1.5 }
    ]) {
      const obj = transaction(bad);
      assert.throws(() => gateway.verifyWebhook(webhook(obj, sign(obj))), WebhookVerificationError);
    }
  });

  it('signs the documented field order with booleans in lower case', () => {
    const obj = transaction();
    assert.equal(
      signedString(obj),
      '1000002024-06-13T11:33:44.592345EGPfalsefalse1920364654097558truefalsefalsefalsetruefalse217503754302852false2346MasterCardcardtrue'
    );
  });

  it('accepts an upper-case hmac and an array of body bytes', () => {
    const obj = transaction();
    const req = webhook(obj, sign(obj).toUpperCase());
    assert.equal(gateway.verifyWebhook({ ...req, body: Buffer.from(req.body) }).id, '192036465');
  });

  it('rejects a changed body', () => {
    const obj = transaction();
    const hmac = sign(obj);
    assert.throws(() => gateway.verifyWebhook(webhook(transaction({ amount_cents: 1 }), hmac)), WebhookVerificationError);
    assert.throws(() => gateway.verifyWebhook(webhook(transaction({ success: false }), hmac)), WebhookVerificationError);
  });

  it('rejects a missing, empty or wrong hmac, and one made with another secret', () => {
    const obj = transaction();
    assert.throws(() => gateway.verifyWebhook(webhook(obj, undefined)), WebhookVerificationError);
    assert.throws(() => gateway.verifyWebhook(webhook(obj, '')), WebhookVerificationError);
    assert.throws(() => gateway.verifyWebhook(webhook(obj, 'abc')), WebhookVerificationError);
    assert.throws(() => gateway.verifyWebhook(webhook(obj, sign(obj, 'other-secret'))), WebhookVerificationError);
  });

  it('rejects bodies that are not a transaction callback', () => {
    const hmac = sign(transaction());
    assert.throws(() => gateway.verifyWebhook({ body: 'not json', headers: {}, query: { hmac } }), WebhookVerificationError);
    assert.throws(
      () => gateway.verifyWebhook({ body: JSON.stringify({ type: 'TOKEN', obj: transaction() }), headers: {}, query: { hmac } }),
      WebhookVerificationError
    );
    assert.throws(
      () => gateway.verifyWebhook({ body: JSON.stringify({ type: 'TRANSACTION' }), headers: {}, query: { hmac } }),
      WebhookVerificationError
    );
  });

  it('rejects a payload with a null field in the signed list', () => {
    const obj = transaction({ source_data: { pan: null, type: 'wallet', sub_type: 'Wallet' } });
    assert.throws(() => gateway.verifyWebhook(webhook(obj, 'a'.repeat(128))), WebhookVerificationError);
  });

  it('needs hmacSecret', () => {
    const obj = transaction();
    const without = new PaymobGateway(options({ hmacSecret: undefined }));
    assert.throws(() => without.verifyWebhook(webhook(obj, sign(obj))), ConfigurationError);
  });
});
