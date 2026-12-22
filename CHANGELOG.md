# Changelog

## 0.1.0 (unreleased)

First release. Not published to npm yet, and not yet tested against the live gateway sandboxes.

- `MoyasarGateway`, `TapGateway` and `PaymobGateway`, each implementing `PaymentGateway`: `createPaymentLink()`, `getPayment()` and `verifyWebhook()`.
- Amounts are integers in the currency's minor unit. `currencyDecimals()`, `toMajorString()`, `toMajorNumber()` and `toMinor()` convert correctly for 2-decimal and 3-decimal currencies. A currency missing from `CURRENCY_DECIMALS` is refused.
- `paymentInputIssues()` and `assertValidPaymentInput()` check the input before any request is sent.
- Typed errors: `PaymentInputError`, `ConfigurationError`, `GatewayError` (with `status`, 0 when there was no response) and `WebhookVerificationError`.
- Webhook checks use constant-time comparison. `getHeader()` and `safeEqual()` are exported for your own handlers.
- A shared status type: `pending`, `paid`, `failed`, `expired`, `cancelled`, `refunded` and `unknown`. The gateway's own value is kept in `gatewayStatus`.
- Zero runtime dependencies. Requests are never redirected, and keys are sent only to the gateway's host.
- Not included: refunds, captures, subscriptions and saved cards.
