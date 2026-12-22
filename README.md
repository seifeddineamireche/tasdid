# tasdid

[![CI](https://github.com/seifeddineamireche/tasdid/actions/workflows/ci.yml/badge.svg)](https://github.com/seifeddineamireche/tasdid/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

tasdid is a TypeScript library for three payment gateways used in the Middle East and North Africa: **Moyasar**, **Tap Payments** and **Paymob**. For each one it can create a payment link, read the status of a payment, and verify a webhook. It has zero runtime dependencies and uses only `fetch` and `node:crypto`.

> **Unofficial.** tasdid is not made, endorsed or supported by Moyasar, Tap Payments or Paymob. It was written from their public documentation and has **not yet been tested against their live sandboxes** (see [Limits](#limits)). Use test keys first.

تسديد: مكتبة TypeScript مفتوحة المصدر وبدون اعتماديات لإنشاء روابط الدفع وقراءة حالة الدفع والتحقق من الـ webhook في بوابات ميسر (Moyasar) وتاب (Tap) وباي موب (Paymob). المكتبة غير رسمية وغير تابعة لأي من هذه البوابات، ولم تُجرَّب بعد على بيئاتها التجريبية الحية.

## Install

tasdid is not on npm yet. Until the first release, build it from source (Node.js 20 or later):

```sh
git clone https://github.com/seifeddineamireche/tasdid.git
cd tasdid
npm ci
npm run build
```

After the first release it will be `npm install tasdid`. ESM only.

## Quick start

```ts
import { MoyasarGateway, GatewayError, PaymentInputError } from 'tasdid';

const gateway = new MoyasarGateway({ secretKey: process.env.MOYASAR_SECRET_KEY! });

try {
  const link = await gateway.createPaymentLink({
    amount: 19900, // 199.00 SAR, in halalas
    currency: 'SAR',
    description: 'Order 1042',
    reference: 'order-1042',
    returnUrl: 'https://shop.example.com/thanks'
  });
  console.log(link.url, link.id, link.testMode);

  // Later, for example when the customer comes back to returnUrl:
  const payment = await gateway.getPayment(link.id);
  if (payment.status === 'paid') {
    // fulfil the order
  }
} catch (err) {
  if (err instanceof PaymentInputError) console.error(err.issues);
  else if (err instanceof GatewayError) console.error(err.status, err.message);
  else throw err;
}
```

All three gateways implement the same `PaymentGateway` interface: `createPaymentLink(input)`, `getPayment(id)` and `verifyWebhook(request)`. Only their options differ.

## Amounts

`amount` is always an **integer in the currency's minor unit**: `19900` is 199.00 SAR. This matters for the currencies with three decimals, where one major unit is 1000 minor units, not 100:

| Currency | Decimals | Example |
| --- | --- | --- |
| BHD, IQD, JOD, KWD, LYD, OMR, TND | 3 | `1500` is 1.500 KWD |
| AED, DZD, EGP, EUR, GBP, LBP, MAD, PKR, QAR, SAR, TRY, USD, YER | 2 | `19900` is 199.00 SAR |

The helpers are exported: `currencyDecimals()`, `toMajorString()`, `toMajorNumber()` and `toMinor()`. A currency that is not in `CURRENCY_DECIMALS` is refused with a `PaymentInputError` rather than guessed. Each gateway also refuses currencies it does not support.

## Errors

| Error | When |
| --- | --- |
| `PaymentInputError` | The input is invalid, or a currency is unsupported. `issues` lists every problem. Nothing was sent. |
| `ConfigurationError` | A gateway was created with a missing or blank option, or a webhook check needs an option that was not set. |
| `GatewayError` | The gateway answered with an error, or could not be reached. `status` is the HTTP status, or `0` for a network error or timeout. `body` holds the gateway's answer. |
| `WebhookVerificationError` | The signature or secret is missing or wrong, or the body is not a payment notification. |

All extend `TasdidError`. tasdid never builds a fake link: when something is missing it throws.

## Webhooks

1. Pass the **raw** request body, exactly as received, together with the headers. Do not parse and re-serialize it first, or the signature will not match.
2. Call `verifyWebhook()`. It throws `WebhookVerificationError` if the check fails, and returns a `PaymentRecord` if it passes.
3. A valid webhook proves who sent it. It does not prove that it is fresh, or that it arrives only once. Call `getPayment(record.id)` and act on that status before you fulfil an order.
4. Make fulfilment idempotent, because gateways can send the same notification more than once.

The record from `verifyWebhook()` holds only what the signature covers. Tap and Paymob do not sign your order reference or their live/test flag. So for them, `record.reference` is `undefined`, and `record.testMode` comes from the key you configured, never from the payload. Signed fields must also have the exact documented types: a number sent as a string, or the string `"true"` in place of a boolean, is refused. Otherwise a valid signature could be reused with different values. Read the reference from `getPayment()`.

```ts
// Express: app.post('/hooks/pay', express.raw({ type: '*/*' }), handler)
const record = gateway.verifyWebhook({ body: req.body, headers: req.headers });
const current = await gateway.getPayment(record.id);
if (current.status === 'paid') await fulfilOnce(current.reference ?? current.id);
res.sendStatus(200);
```

## Gateways

Each section below was written from the gateway's public documentation. None of them has been run against the gateway's live sandbox yet.

### Moyasar

Creates a Moyasar **invoice**, which is Moyasar's hosted payment link (`POST /v1/invoices`).

```ts
import { MoyasarGateway } from 'tasdid';

const moyasar = new MoyasarGateway({
  secretKey: process.env.MOYASAR_SECRET_KEY!,        // sk_test_... or sk_live_...
  webhookSecret: process.env.MOYASAR_WEBHOOK_SECRET  // needed only for verifyWebhook()
});
```

- Currencies are SAR, AED, BHD, KWD, QAR and USD. Every currency except SAR must be enabled on your account by Moyasar. The minimum amount is 100 minor units.
- `returnUrl` is sent as `success_url`, and `webhookUrl` as the invoice `callback_url`. `reference` and `customer` are stored in the invoice `metadata`. The invoice `phone` field is not used, because it sends an SMS and needs extra account setup.
- **Webhooks.** Moyasar does not sign webhooks. In the dashboard, add your URL and choose a Secret Token. Moyasar then sends that token as `secret_token` in the JSON body. Pass the same value as `webhookSecret`, and `verifyWebhook()` compares the two in constant time. Only `payment_*` events are accepted, and the event's `live` flag must match the key: a live event is refused by a `sk_test_` gateway and the reverse. The key must start with `sk_test_` or `sk_live_`, or the constructor throws `ConfigurationError`.
- `getPayment(id)` reads the invoice. On a webhook record, `id` is the payment's `invoice_id` when Moyasar sends one, so you can pass it straight to `getPayment()`.

| Moyasar invoice status | tasdid |
| --- | --- |
| `initiated`, `on_hold` | `pending` |
| `paid` | `paid` |
| `failed` | `failed` |
| `expired` | `expired` |
| `canceled`, `voided` | `cancelled` |
| `refunded` | `refunded` |
| anything else | `unknown` |

On a webhook payment, `authorized` maps to `pending` and `captured` to `paid`.

### Tap Payments

Creates a **charge** that opens Tap's hosted payment page (`POST /v2/charges/`, source `src_all`).

```ts
import { TapGateway } from 'tasdid';

const tap = new TapGateway({ secretKey: process.env.TAP_SECRET_KEY! }); // sk_test_... or sk_live_...

const link = await tap.createPaymentLink({
  amount: 1500, // 1.500 KWD
  currency: 'KWD',
  description: 'Order 42',
  customer: { name: 'Amal', email: 'amal@example.com', phone: '+96551234567' },
  reference: 'order-42',
  returnUrl: 'https://shop.example.com/return',
  webhookUrl: 'https://shop.example.com/hooks/tap'
});
```

- Tap requires `customer.name`, `customer.email` and `returnUrl`. tasdid throws `PaymentInputError` if one is missing, rather than sending a placeholder. The whole name goes in `first_name`.
- A phone number is split into its country calling code and national number from a table of ITU codes. A national number that starts with `0` is refused, because Tap takes it as an integer.
- Currencies are AED, BHD, EUR, GBP, KWD, OMR, QAR, SAR and USD. Tap takes amounts in major units, and tasdid converts them with the right number of decimals.
- **Webhooks.** `webhookUrl` is sent as `post.url`. `verifyWebhook({ body, headers })` checks the `hashstring` header. That header is an HMAC-SHA256 made with your secret key, over the charge's id, amount, currency, references, status and creation time. Only `charge` notifications are accepted.
- Tap does not document its key prefixes. tasdid treats `sk_test_` as test and `sk_live_` as live, and refuses any other key.

| Tap charge status | tasdid |
| --- | --- |
| `INITIATED`, `IN PROGRESS` | `pending` |
| `CAPTURED` | `paid` |
| `FAILED`, `DECLINED`, `RESTRICTED` | `failed` |
| `ABANDONED`, `CANCELLED`, `VOID` | `cancelled` |
| `TIMEDOUT` | `expired` |
| `UNKNOWN` or anything else | `unknown` |

### Paymob

Creates a Paymob **intention** (`POST /v1/intention/`) and returns the Unified Checkout URL for it.

```ts
import { PaymobGateway } from 'tasdid';

const paymob = new PaymobGateway({
  secretKey: process.env.PAYMOB_SECRET_KEY!,
  publicKey: process.env.PAYMOB_PUBLIC_KEY!,
  integrationIds: [123456],                   // your payment integration ids
  hmacSecret: process.env.PAYMOB_HMAC_SECRET, // needed only for verifyWebhook()
  apiKey: process.env.PAYMOB_API_KEY          // needed only for getPayment()
  // baseUrl: 'https://ksa.paymob.com'        // outside Egypt: ksa., uae. or oman.paymob.com
});

const link = await paymob.createPaymentLink({
  amount: 19900,
  currency: 'EGP',
  description: 'Order 1',
  customer: { name: 'Mona Hassan', phone: '+201000000000' },
  reference: 'INV-1'
});
// link.id is "ref:INV-1"
```

- Paymob requires a phone number in `billing_data`, so `customer.phone` is required. `last_name` is sent only when the name has two or more words, and `email` only when it is given. Paymob may still reject a missing last name or email. Nothing is filled with placeholders.
- `link.id` is `ref:<reference>`. When you give no `reference`, tasdid generates a UUID. The intention id is in `link.raw`.
- Currencies are EGP, SAR, AED and OMR. The default host is Egypt's `https://accept.paymob.com`. For other regions, set `baseUrl`.
- **Webhooks.** Set a "transaction processed" callback in the dashboard, and Paymob adds `?hmac=...` to the URL. Pass the query as well: `paymob.verifyWebhook({ body, headers, query })`. The check is HMAC-SHA512 over the 20 documented fields, in order. A payload with a null signed field is refused, because the docs do not say how to write it.
- **`getPayment()`** needs `apiKey`, which is not the Secret Key. It gets an auth token from `/api/auth/tokens`. Then it reads the transaction with that token as a Bearer token:
  - by id, from `/api/acceptance/transactions/{id}`;
  - by reference, from `/api/ecommerce/orders/transaction_inquiry`.

  The documentation pages do not show these paths. They are taken from Paymob's official [Postman collection](https://github.com/PaymobAccept/API-Postman-Collections/blob/main/Transaction%20Inquiry%20API.postman_collection.json). tasdid refuses an answer whose transaction id, or `merchant_order_id`, is not the one asked for. A lookup by reference returns the last transaction of that order, so use a different reference for every order.
- The GET redirect callback that Paymob sends to the browser is not supported. Use the server-to-server callback.

Paymob gives flags rather than a status, so tasdid maps them, checking in this order:

| Paymob transaction | tasdid |
| --- | --- |
| `is_voided` | `cancelled` |
| `is_refunded` | `refunded` |
| `pending` | `pending` |
| `success`, authorized but not yet captured | `pending` |
| `success` | `paid` |
| `success` false and `pending` false | `failed` |
| anything else | `unknown` |

## Security

- Secret keys stay on your server. Never put them in a browser or a mobile app, and never commit them.
- Use test keys first. `testMode` on a gateway, a link and a record tells you which kind of key is in use.
- Keys are sent only to the gateway's host, or to the `baseUrl` you set yourself. Redirects are not followed.
- See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Limits

- Not yet tested against the live sandboxes of Moyasar, Tap Payments or Paymob. The requests and webhook checks follow the public documentation, and the tests use mock responses shaped like the documented examples. Expect differences until someone runs it against a real account, and please report them.
- Payment links, status reads and webhook checks only. No refunds, captures, subscriptions, saved cards or payouts.
- Currencies that are not in `CURRENCY_DECIMALS` are refused.
- Not on npm yet.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). To add a gateway, implement `PaymentGateway` in one file, with tests built from documented fixtures.

## License

MIT. See [LICENSE](LICENSE).
