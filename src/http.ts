import { timingSafeEqual } from 'node:crypto';
import { GatewayError } from './errors.js';
import type { ClientOptions, GatewayId } from './types.js';

export const DEFAULT_TIMEOUT_MS = 30_000;

export interface JsonRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  /** Serialized with JSON.stringify. */
  body?: unknown;
}

export interface JsonResponse {
  status: number;
  /** Parsed JSON, or undefined when the body is empty or not JSON. */
  body: unknown;
  text: string;
}

export interface ResolvedClientOptions {
  fetch: typeof fetch;
  timeoutMs: number;
}

export function resolveClientOptions(options: ClientOptions): ResolvedClientOptions {
  return {
    fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  };
}

/**
 * Sends one JSON request and returns the status and body for any HTTP status. Throws GatewayError
 * with status 0 when there is no response (network error or timeout). Redirects are not followed:
 * a payment API that redirects is treated as an error, so credentials never go to another host.
 */
export async function requestJson(
  gateway: GatewayId,
  request: JsonRequest,
  options: ResolvedClientOptions
): Promise<JsonResponse> {
  const headers: Record<string, string> = { Accept: 'application/json', ...request.headers };
  if (request.body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  let text: string;
  try {
    response = await options.fetch(request.url, {
      method: request.method,
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs)
    });
    // Inside the try: the timeout also covers reading the body.
    text = await response.text();
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    const message =
      name === 'TimeoutError' || name === 'AbortError'
        ? `request timed out after ${options.timeoutMs} ms`
        : `request failed: ${(err as Error)?.message ?? String(err)}`;
    throw new GatewayError(gateway, 0, message, undefined, { cause: err });
  }
  let body: unknown;
  if (text.trim() !== '') {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  if (response.status >= 300 && response.status < 400) {
    throw new GatewayError(gateway, response.status, `unexpected redirect (HTTP ${response.status})`, body ?? text);
  }
  return { status: response.status, body, text };
}

/** Joins a base URL and a path without doubling or dropping the slash. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/** Header value by name, without regard to case. The first value when the header repeats. */
export function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted || value === undefined) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

/** The raw webhook body as a UTF-8 string. */
export function bodyText(body: string | Uint8Array): string {
  return typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
}

/** Constant-time comparison of two strings (for signatures and shared secrets). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
