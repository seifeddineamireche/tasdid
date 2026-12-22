# Contributing to tasdid

Thank you for helping. tasdid is small on purpose: payment links, payment status and webhook checks for a few MENA gateways, with no runtime dependencies. It is unofficial and not affiliated with any gateway.

## Setup

You need Node.js 20 or later.

```sh
git clone https://github.com/seifeddineamireche/tasdid.git
cd tasdid
npm ci
npm run typecheck
npm test
npm run build
```

- `npm test` compiles `src` and `tests` into `dist-tests/` with `tsc` and runs `dist-tests/tests/*.test.js` with `node:test`.
- The code is TypeScript in strict mode, ESM with NodeNext, so relative imports end in `.js`.

## Rules

- No runtime dependencies. `dependencies` in `package.json` stays empty. Use `node:` built-ins.
- No test touches the network. Pass a mock `fetch` through the gateway options.
- Never send a request to a payment API from a test, a script or an example, and never commit a real key.
- Do not invent API fields, statuses or headers. Take them from the gateway's public documentation.

## Adding a gateway

1. Create one file, `src/gateways/<name>.ts`. It exports an options interface that extends `ClientOptions` and a class that implements `PaymentGateway` from `src/types.ts`. Add the gateway id to `GatewayId` and re-export the file from `src/index.ts`.
2. In the constructor, throw `ConfigurationError` for a missing or blank required option, and set `testMode` from the key format the documentation defines.
3. `createPaymentLink()` calls `assertValidPaymentInput()` first, refuses currencies the gateway does not support, converts the amount with `src/money.ts` (never by dividing by 100), and sends only fields the documentation defines. If the API requires a value the input lacks, throw `PaymentInputError` naming it. Never send placeholder values.
4. Send requests with `requestJson()`. Turn a non-2xx answer into a `GatewayError` that carries the gateway's own message and the status.
5. `getPayment()` maps the gateway's status to `PaymentStatus`, keeps the original in `gatewayStatus`, and returns minor units. An unknown status maps to `unknown` and does not throw.
6. `verifyWebhook()` implements exactly the documented check, compares with `safeEqual()`, and throws `WebhookVerificationError` on a bad or missing signature.
7. Put the documentation URL in a comment above each request and each signature check. Where the documentation is unclear, say so in a comment.
8. Add `tests/<name>.test.ts` with fixtures shaped like the documented examples. Cover the request (method, URL, auth header, body, amount unit), the response mapping, error answers, network errors, every documented status, webhook success, a changed body and a missing signature, and constructor errors.
9. Add a section to the README and an entry to `CHANGELOG.md`.

## Before opening a pull request

- `npm run typecheck` and `npm test` pass.
- The README and `CHANGELOG.md` are updated if behaviour changed.
- Commits carry your own name and email. Describe what changed and why.

By contributing you agree that your work is released under the MIT license.
