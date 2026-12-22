# Security Policy

## Supported versions

tasdid is at version 0.1.0 and has not been released yet. Only the `main` branch is supported.

## Reporting a vulnerability

Please do not report vulnerabilities in public issues. Report them privately at
https://github.com/seifeddineamireche/tasdid/security/advisories/new.

Include the version or commit, what you did, and what you expected. Do not include real secret keys or real customer data in a report.

## How tasdid handles keys

- Keys are passed to the gateway constructors by your code and held in memory. tasdid does not read environment variables, write files or log anything.
- A key is sent only to the gateway's own API host (or to the `baseUrl` you set yourself). Redirects are not followed: a redirect from a payment API is an error, so a key is never forwarded to another host.
- Error messages and `GatewayError.body` carry what the gateway answered. They do not contain your keys. The `raw` field of a result is the gateway's response unchanged, so treat it as you would any payment data and do not log it blindly.
- Webhook signatures and shared secrets are compared in constant time.
- There are no runtime dependencies, so there is no dependency supply chain in the installed package.

## What tasdid does not protect you from

- A valid webhook proves who sent it. It does not prove the message is fresh or that it arrives once. Call `getPayment()` before you fulfil an order and make fulfilment idempotent.
- Keep secret keys on your server. Never put them in a browser, a mobile app or a public repository.
- If a key leaks, rotate it in the gateway's dashboard. tasdid cannot do that for you.
- tasdid has not yet been tested against the live gateway sandboxes. Use test keys first.
