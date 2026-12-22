import type { GatewayId } from './types.js';

export class TasdidError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The input to createPaymentLink() is invalid. `issues` lists every problem found. */
export class PaymentInputError extends TasdidError {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid payment input: ${issues.join('; ')}`);
    this.issues = issues;
  }
}

/** A gateway was created with missing or malformed options, for example no secret key. */
export class ConfigurationError extends TasdidError {}

/**
 * The gateway answered with an error, or could not be reached. `status` is the HTTP status, or 0
 * when there was no response (network error or timeout).
 */
export class GatewayError extends TasdidError {
  readonly gateway: GatewayId;
  readonly status: number;
  readonly body: unknown;
  constructor(gateway: GatewayId, status: number, message: string, body?: unknown, options?: { cause?: unknown }) {
    super(`${gateway}: ${message}`, options);
    this.gateway = gateway;
    this.status = status;
    this.body = body;
  }
}

/** A webhook failed its signature or secret check, or is not a payment notification. */
export class WebhookVerificationError extends TasdidError {}
