import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { ConfigurationError, GatewayError, PaymentInputError, WebhookVerificationError } from '../src/errors.js';
import { TapGateway, splitPhone } from '../src/gateways/tap.js';

const KEY = 'sk_test_tasdid_not_a_real_key';

interface Call {
  url: string;
  init: RequestInit;
}

function mockFetch(status: number, body: unknown): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  };
  return { fetch: impl as typeof fetch, calls };
}

function failingFetch(): typeof fetch {
  return (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
}

function sentBody(call: Call | undefined): Record<string, unknown> {
  assert.ok(call);
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

function chargeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'chg_TS02A5020241112Ml2l0809283',
    object: 'charge',
    live_mode: false,
    status: 'INITIATED',
    amount: 1.5,
    currency: 'KWD',
    reference: { transaction: 'txn_01', order: 'ord_01' },
    transaction: { created: '1731412345678', url: 'https://checkout.payments.tap.company/test?mode=page&token=abc' },
    ...overrides
  };
}

const INPUT = {
  amount: 1500,
  currency: 'KWD',
  description: 'Order 42',
  customer: { name: 'Amal', email: 'amal@example.com', phone: '+96551234567' },
  reference: 'ord_42',
  returnUrl: 'https://shop.example.com/return',
  webhookUrl: 'https://shop.example.com/hooks/tap',
  metadata: { udf1: 'cart-9' }
};

function gateway(fetchImpl: typeof fetch, extra: { baseUrl?: string } = {}): TapGateway {
  return new TapGateway({ secretKey: KEY, fetch: fetchImpl, ...extra });
}

test('constructor requires a secret key', () => {
  assert.throws(() => new TapGateway({ secretKey: '' }), ConfigurationError);
  assert.throws(() => new TapGateway({ secretKey: '   ' }), ConfigurationError);
});

test('constructor sets testMode from the key prefix', () => {
  assert.equal(new TapGateway({ secretKey: 'sk_test_abc' }).testMode, true);
  assert.equal(new TapGateway({ secretKey: 'sk_live_abc' }).testMode, false);
  assert.equal(new TapGateway({ secretKey: 'sk_live_abc' }).id, 'tap');
});

test('constructor refuses a key with an unknown prefix', () => {
  assert.throws(() => new TapGateway({ secretKey: 'pk_test_abc' }), ConfigurationError);
});

test('createPaymentLink sends the documented request with a 3-decimal amount', async () => {
  const mock = mockFetch(200, chargeBody());
  const link = await gateway(mock.fetch).createPaymentLink(INPUT);
  assert.equal(mock.calls.length, 1);
  const call = mock.calls[0];
  assert.ok(call);
  assert.equal(call.url, 'https://api.tap.company/v2/charges/');
  assert.equal(call.init.method, 'POST');
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers['Authorization'], `Bearer ${KEY}`);
  assert.equal(headers['Content-Type'], 'application/json');
  assert.deepEqual(sentBody(call), {
    amount: 1.5,
    currency: 'KWD',
    description: 'Order 42',
    customer: { first_name: 'Amal', email: 'amal@example.com', phone: { country_code: 965, number: 51234567 } },
    source: { id: 'src_all' },
    redirect: { url: 'https://shop.example.com/return' },
    reference: { order: 'ord_42' },
    post: { url: 'https://shop.example.com/hooks/tap' },
    metadata: { udf1: 'cart-9' }
  });
  assert.equal(link.gateway, 'tap');
  assert.equal(link.id, 'chg_TS02A5020241112Ml2l0809283');
  assert.equal(link.url, 'https://checkout.payments.tap.company/test?mode=page&token=abc');
  assert.equal(link.amount, 1500);
  assert.equal(link.currency, 'KWD');
  assert.equal(link.status, 'pending');
  assert.equal(link.gatewayStatus, 'INITIATED');
  assert.equal(link.testMode, true);
});

test('createPaymentLink converts a 2-decimal currency', async () => {
  const mock = mockFetch(200, chargeBody({ currency: 'SAR', amount: 199 }));
  await gateway(mock.fetch).createPaymentLink({ ...INPUT, amount: 19900, currency: 'SAR', customer: { name: 'Amal', email: 'a@b.co' } });
  const body = sentBody(mock.calls[0]);
  assert.equal(body['amount'], 199);
  assert.equal(body['currency'], 'SAR');
  assert.equal('phone' in (body['customer'] as object), false);
});

test('createPaymentLink sends 5 fils as 0.005', async () => {
  const mock = mockFetch(200, chargeBody());
  await gateway(mock.fetch).createPaymentLink({ ...INPUT, amount: 5 });
  assert.equal(sentBody(mock.calls[0])['amount'], 0.005);
});

test('createPaymentLink omits optional fields that were not given', async () => {
  const mock = mockFetch(200, chargeBody());
  await gateway(mock.fetch).createPaymentLink({
    amount: 1500,
    currency: 'KWD',
    description: 'x',
    customer: { name: 'Amal', email: 'amal@example.com' },
    returnUrl: 'https://shop.example.com/return'
  });
  const body = sentBody(mock.calls[0]);
  assert.equal('reference' in body, false);
  assert.equal('post' in body, false);
  assert.equal('metadata' in body, false);
});

test('createPaymentLink honours baseUrl', async () => {
  const mock = mockFetch(200, chargeBody());
  await gateway(mock.fetch, { baseUrl: 'https://proxy.example.com/tap/' }).createPaymentLink(INPUT);
  assert.equal(mock.calls[0]?.url, 'https://proxy.example.com/tap/charges/');
});

test('createPaymentLink refuses an unsupported currency without calling the API', async () => {
  const mock = mockFetch(200, chargeBody());
  await assert.rejects(gateway(mock.fetch).createPaymentLink({ ...INPUT, currency: 'EGP' }), PaymentInputError);
  assert.equal(mock.calls.length, 0);
});

test('createPaymentLink refuses invalid input', async () => {
  const mock = mockFetch(200, chargeBody());
  await assert.rejects(gateway(mock.fetch).createPaymentLink({ ...INPUT, amount: 0 }), PaymentInputError);
  assert.equal(mock.calls.length, 0);
});

test('createPaymentLink names the missing customer, email and returnUrl', async () => {
  const mock = mockFetch(200, chargeBody());
  const g = gateway(mock.fetch);
  const noCustomer = { ...INPUT, customer: undefined };
  await assert.rejects(g.createPaymentLink(noCustomer), (err: unknown) => {
    assert.ok(err instanceof PaymentInputError);
    assert.match(err.issues.join(' '), /customer/);
    return true;
  });
  await assert.rejects(g.createPaymentLink({ ...INPUT, customer: { name: 'Amal' } }), (err: unknown) => {
    assert.ok(err instanceof PaymentInputError);
    assert.match(err.issues.join(' '), /customer\.email/);
    return true;
  });
  await assert.rejects(g.createPaymentLink({ ...INPUT, returnUrl: undefined }), (err: unknown) => {
    assert.ok(err instanceof PaymentInputError);
    assert.match(err.issues.join(' '), /returnUrl/);
    return true;
  });
  assert.equal(mock.calls.length, 0);
});

test('createPaymentLink throws GatewayError with Tap message and status on 4xx', async () => {
  const mock = mockFetch(401, { errors: [{ code: '1103', description: 'Authentication failed' }] });
  await assert.rejects(gateway(mock.fetch).createPaymentLink(INPUT), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.status, 401);
    assert.equal(err.gateway, 'tap');
    assert.match(err.message, /Authentication failed/);
    return true;
  });
});

test('createPaymentLink throws GatewayError on 5xx with a non-JSON body', async () => {
  const mock = mockFetch(502, 'Bad Gateway');
  await assert.rejects(gateway(mock.fetch).createPaymentLink(INPUT), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.status, 502);
    assert.match(err.message, /Bad Gateway/);
    return true;
  });
});

test('createPaymentLink throws GatewayError status 0 on a network error', async () => {
  await assert.rejects(gateway(failingFetch()).createPaymentLink(INPUT), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.status, 0);
    return true;
  });
});

test('createPaymentLink throws when the answer has no transaction.url', async () => {
  const body = chargeBody();
  body['transaction'] = { created: '1' };
  const mock = mockFetch(200, body);
  await assert.rejects(gateway(mock.fetch).createPaymentLink(INPUT), GatewayError);
});

test('getPayment sends GET with the bearer key and maps a captured charge', async () => {
  const mock = mockFetch(200, chargeBody({ status: 'CAPTURED', reference: { transaction: 'txn_1', order: 'ord_42' } }));
  const record = await gateway(mock.fetch).getPayment('chg_TS02A5020241112Ml2l0809283');
  const call = mock.calls[0];
  assert.equal(call?.url, 'https://api.tap.company/v2/charges/chg_TS02A5020241112Ml2l0809283');
  assert.equal(call?.init.method, 'GET');
  assert.equal((call?.init.headers as Record<string, string>)['Authorization'], `Bearer ${KEY}`);
  assert.equal(record.status, 'paid');
  assert.equal(record.gatewayStatus, 'CAPTURED');
  assert.equal(record.amount, 1500);
  assert.equal(record.currency, 'KWD');
  assert.equal(record.reference, 'ord_42');
  assert.equal(record.testMode, true);
});

test('getPayment maps every documented status', async () => {
  const table: Array<[string, string]> = [
    ['INITIATED', 'pending'],
    ['CAPTURED', 'paid'],
    ['FAILED', 'failed'],
    ['DECLINED', 'failed'],
    ['RESTRICTED', 'failed'],
    ['ABANDONED', 'cancelled'],
    ['CANCELLED', 'cancelled'],
    ['VOID', 'cancelled'],
    ['TIMEDOUT', 'expired'],
    ['UNKNOWN', 'unknown'],
    ['SOMETHING_NEW', 'unknown']
  ];
  for (const [tapStatus, expected] of table) {
    const mock = mockFetch(200, chargeBody({ status: tapStatus }));
    const record = await gateway(mock.fetch).getPayment('chg_1');
    assert.equal(record.status, expected, tapStatus);
    assert.equal(record.gatewayStatus, tapStatus);
  }
});

test('getPayment reports testMode from live_mode', async () => {
  const mock = mockFetch(200, chargeBody({ live_mode: true }));
  assert.equal((await gateway(mock.fetch).getPayment('chg_1')).testMode, false);
});

test('getPayment converts a 2-decimal amount back to minor units', async () => {
  const mock = mockFetch(200, chargeBody({ currency: 'SAR', amount: 199.5 }));
  assert.equal((await gateway(mock.fetch).getPayment('chg_1')).amount, 19950);
});

test('getPayment throws GatewayError on 404 and on network failure', async () => {
  await assert.rejects(
    gateway(mockFetch(404, { errors: [{ description: 'Charge not found' }] }).fetch).getPayment('chg_x'),
    (err: unknown) => err instanceof GatewayError && err.status === 404 && /Charge not found/.test(err.message)
  );
  await assert.rejects(gateway(failingFetch()).getPayment('chg_x'), (err: unknown) => err instanceof GatewayError && err.status === 0);
});

test('getPayment rejects a blank id', async () => {
  await assert.rejects(gateway(mockFetch(200, {}).fetch).getPayment(' '), PaymentInputError);
});

// Signed text per https://developers.tap.company/docs/webhook, written out here independently of tap.ts.
function sign(parts: { id: string; amount: string; currency: string; gateway: string; payment: string; status: string; created: string }): string {
  const text =
    'x_id' + parts.id +
    'x_amount' + parts.amount +
    'x_currency' + parts.currency +
    'x_gateway_reference' + parts.gateway +
    'x_payment_reference' + parts.payment +
    'x_status' + parts.status +
    'x_created' + parts.created;
  return createHmac('sha256', KEY).update(text).digest('hex');
}

const WEBHOOK_PAYLOAD = {
  id: 'chg_TS02A5020241112Ml2l0809283',
  object: 'charge',
  live_mode: false,
  status: 'CAPTURED',
  amount: 1.5,
  currency: 'KWD',
  reference: { gateway: 'gw_123', payment: 'pay_456', order: 'ord_42' },
  transaction: { created: '1731412345678' }
};

function webhook(payload: unknown, hash: string | undefined): { body: string; headers: Record<string, string> } {
  return { body: JSON.stringify(payload), headers: hash === undefined ? {} : { Hashstring: hash } };
}

test('verifyWebhook accepts a valid hashstring and pads a 3-decimal amount', () => {
  const hash = sign({
    id: WEBHOOK_PAYLOAD.id, amount: '1.500', currency: 'KWD', gateway: 'gw_123', payment: 'pay_456',
    status: 'CAPTURED', created: '1731412345678'
  });
  const record = new TapGateway({ secretKey: KEY }).verifyWebhook(webhook(WEBHOOK_PAYLOAD, hash));
  assert.equal(record.status, 'paid');
  assert.equal(record.amount, 1500);
  assert.equal(record.currency, 'KWD');
  assert.equal(record.id, WEBHOOK_PAYLOAD.id);
  assert.equal(record.reference, undefined);
});

test('verifyWebhook ignores unsigned reference.order and live_mode', () => {
  const hash = sign({
    id: WEBHOOK_PAYLOAD.id, amount: '1.500', currency: 'KWD', gateway: 'gw_123', payment: 'pay_456',
    status: 'CAPTURED', created: '1731412345678'
  });
  const forged = {
    ...WEBHOOK_PAYLOAD,
    live_mode: true,
    reference: { gateway: 'gw_123', payment: 'pay_456', order: 'victim_order' }
  };
  const record = new TapGateway({ secretKey: KEY }).verifyWebhook(webhook(forged, hash));
  assert.equal(record.reference, undefined);
  assert.equal(record.testMode, true);
  assert.equal(record.status, 'paid');
});

test('verifyWebhook formats a 2-decimal amount with two places', () => {
  const payload = { ...WEBHOOK_PAYLOAD, amount: 100, currency: 'SAR' };
  const hash = sign({
    id: payload.id, amount: '100.00', currency: 'SAR', gateway: 'gw_123', payment: 'pay_456',
    status: 'CAPTURED', created: '1731412345678'
  });
  const record = new TapGateway({ secretKey: KEY }).verifyWebhook(webhook(payload, hash.toUpperCase()));
  assert.equal(record.amount, 10000);
});

test('verifyWebhook uses an empty gateway reference when absent', () => {
  const payload = { ...WEBHOOK_PAYLOAD, reference: { payment: 'pay_456' } };
  const hash = sign({
    id: payload.id, amount: '1.500', currency: 'KWD', gateway: '', payment: 'pay_456',
    status: 'CAPTURED', created: '1731412345678'
  });
  assert.equal(new TapGateway({ secretKey: KEY }).verifyWebhook(webhook(payload, hash)).status, 'paid');
});

test('verifyWebhook accepts a Uint8Array body and any header case', () => {
  const hash = sign({
    id: WEBHOOK_PAYLOAD.id, amount: '1.500', currency: 'KWD', gateway: 'gw_123', payment: 'pay_456',
    status: 'CAPTURED', created: '1731412345678'
  });
  const record = new TapGateway({ secretKey: KEY }).verifyWebhook({
    body: new TextEncoder().encode(JSON.stringify(WEBHOOK_PAYLOAD)),
    headers: { HASHSTRING: [hash] }
  });
  assert.equal(record.status, 'paid');
});

test('verifyWebhook rejects a changed body', () => {
  const hash = sign({
    id: WEBHOOK_PAYLOAD.id, amount: '1.500', currency: 'KWD', gateway: 'gw_123', payment: 'pay_456',
    status: 'CAPTURED', created: '1731412345678'
  });
  const tampered = { ...WEBHOOK_PAYLOAD, status: 'FAILED' };
  assert.throws(() => new TapGateway({ secretKey: KEY }).verifyWebhook(webhook(tampered, hash)), WebhookVerificationError);
  const cheaper = { ...WEBHOOK_PAYLOAD, amount: 0.5 };
  assert.throws(() => new TapGateway({ secretKey: KEY }).verifyWebhook(webhook(cheaper, hash)), WebhookVerificationError);
});

test('verifyWebhook rejects a signature made with another key', () => {
  const wrong = createHmac('sha256', 'sk_test_other').update('x').digest('hex');
  assert.throws(() => new TapGateway({ secretKey: KEY }).verifyWebhook(webhook(WEBHOOK_PAYLOAD, wrong)), WebhookVerificationError);
});

test('verifyWebhook rejects a missing hashstring, bad JSON and non-charge objects', () => {
  const g = new TapGateway({ secretKey: KEY });
  assert.throws(() => g.verifyWebhook(webhook(WEBHOOK_PAYLOAD, undefined)), WebhookVerificationError);
  assert.throws(() => g.verifyWebhook({ body: 'not json', headers: { hashstring: 'abc' } }), WebhookVerificationError);
  assert.throws(() => g.verifyWebhook(webhook({ ...WEBHOOK_PAYLOAD, object: 'refund' }, 'abc')), WebhookVerificationError);
  assert.throws(() => g.verifyWebhook(webhook({ id: 'x', object: 'charge' }, 'abc')), WebhookVerificationError);
});

test('splitPhone uses prefix-free calling codes', () => {
  assert.deepEqual(splitPhone('+966500000000'), { country_code: 966, number: 500000000 });
  assert.deepEqual(splitPhone('+96551234567'), { country_code: 965, number: 51234567 });
  assert.deepEqual(splitPhone('+971501234567'), { country_code: 971, number: 501234567 });
  assert.deepEqual(splitPhone('+97339123456'), { country_code: 973, number: 39123456 });
  assert.deepEqual(splitPhone('+201001234567'), { country_code: 20, number: 1001234567 });
  assert.deepEqual(splitPhone('+962791234567'), { country_code: 962, number: 791234567 });
  assert.deepEqual(splitPhone('+14155550123'), { country_code: 1, number: 4155550123 });
  assert.deepEqual(splitPhone('+447911123456'), { country_code: 44, number: 7911123456 });
});

test('splitPhone handles shared, 2-digit and 3-digit Arab and African codes', () => {
  assert.deepEqual(splitPhone('+79161234567'), { country_code: 7, number: 9161234567 });
  assert.deepEqual(splitPhone('+212612345678'), { country_code: 212, number: 612345678 });
  assert.deepEqual(splitPhone('+213551234567'), { country_code: 213, number: 551234567 });
  assert.deepEqual(splitPhone('+21622123456'), { country_code: 216, number: 22123456 });
  assert.deepEqual(splitPhone('+218912345678'), { country_code: 218, number: 912345678 });
  assert.deepEqual(splitPhone('+249912345678'), { country_code: 249, number: 912345678 });
  assert.deepEqual(splitPhone('+96899123456'), { country_code: 968, number: 99123456 });
  assert.deepEqual(splitPhone('+96171123456'), { country_code: 961, number: 71123456 });
  assert.deepEqual(splitPhone('+9647701234567'), { country_code: 964, number: 7701234567 });
  assert.deepEqual(splitPhone('+97455123456'), { country_code: 974, number: 55123456 });
});

test('verifyWebhook signs a numeric transaction.created as its decimal text', () => {
  const payload = { ...WEBHOOK_PAYLOAD, transaction: { created: 1731412345678 } };
  const hash = sign({
    id: payload.id, amount: '1.500', currency: 'KWD', gateway: 'gw_123', payment: 'pay_456',
    status: 'CAPTURED', created: '1731412345678'
  });
  assert.equal(new TapGateway({ secretKey: KEY }).verifyWebhook(webhook(payload, hash)).status, 'paid');
});

test('splitPhone refuses unknown codes and leading-zero national numbers', () => {
  assert.throws(() => splitPhone('+2101234567'), PaymentInputError);
  assert.throws(() => splitPhone('+39012345678'), PaymentInputError);
  assert.throws(() => splitPhone('not a phone'), PaymentInputError);
});

test('createPaymentLink sends a Qatari phone with its own calling code, not 966', async () => {
  const mock = mockFetch(200, chargeBody());
  await gateway(mock.fetch).createPaymentLink({ ...INPUT, customer: { name: 'Amal', email: 'a@b.co', phone: '+97455123456' } });
  const customer = sentBody(mock.calls[0])['customer'] as { phone: unknown };
  assert.deepEqual(customer.phone, { country_code: 974, number: 55123456 });
});
