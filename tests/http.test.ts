import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TIMEOUT_MS,
  bodyText,
  getHeader,
  joinUrl,
  requestJson,
  resolveClientOptions,
  safeEqual,
  type ResolvedClientOptions
} from '../src/http.js';
import { GatewayError } from '../src/errors.js';

interface Call {
  url: string;
  init: RequestInit;
}

function mockFetch(respond: (call: Call) => Response | Promise<Response>): {
  options: ResolvedClientOptions;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { options: { fetch: fetchImpl, timeoutMs: 1000 }, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('resolveClientOptions: defaults', () => {
  const resolved = resolveClientOptions({});
  assert.equal(resolved.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(DEFAULT_TIMEOUT_MS, 30_000);
  assert.equal(typeof resolved.fetch, 'function');
});

test('resolveClientOptions: uses the given fetch and timeout', () => {
  const fetchImpl = (async () => json({})) as typeof fetch;
  const resolved = resolveClientOptions({ fetch: fetchImpl, timeoutMs: 5 });
  assert.equal(resolved.fetch, fetchImpl);
  assert.equal(resolved.timeoutMs, 5);
});

test('requestJson: POST sends Accept, Content-Type, the JSON body and the caller headers', async () => {
  const { options, calls } = mockFetch(() => json({ id: 'x' }, 201));
  const res = await requestJson(
    'moyasar',
    { method: 'POST', url: 'https://api.example.test/v1/things', headers: { Authorization: 'Bearer k' }, body: { a: 1, b: 'two' } },
    options
  );
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, 'https://api.example.test/v1/things');
  assert.equal(call.init.method, 'POST');
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers['Accept'], 'application/json');
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers['Authorization'], 'Bearer k');
  assert.equal(call.init.body, JSON.stringify({ a: 1, b: 'two' }));
  assert.equal(call.init.redirect, 'manual');
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { id: 'x' });
});

test('requestJson: GET without a body sends no Content-Type and no body', async () => {
  const { options, calls } = mockFetch(() => json({ ok: true }));
  await requestJson('tap', { method: 'GET', url: 'https://api.example.test/x', headers: {} }, options);
  const call = calls[0]!;
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers['Accept'], 'application/json');
  assert.equal(headers['Content-Type'], undefined);
  assert.equal(call.init.body, undefined);
});

test('requestJson: a non-JSON body gives body undefined and keeps the text', async () => {
  const { options } = mockFetch(() => new Response('<html>Bad gateway</html>', { status: 502 }));
  const res = await requestJson('paymob', { method: 'GET', url: 'https://api.example.test/x', headers: {} }, options);
  assert.equal(res.status, 502);
  assert.equal(res.body, undefined);
  assert.equal(res.text, '<html>Bad gateway</html>');
});

test('requestJson: an empty body gives body undefined', async () => {
  const { options } = mockFetch(() => new Response(null, { status: 204 }));
  const res = await requestJson('moyasar', { method: 'GET', url: 'https://api.example.test/x', headers: {} }, options);
  assert.equal(res.status, 204);
  assert.equal(res.body, undefined);
  assert.equal(res.text, '');
});

test('requestJson: 4xx and 5xx are returned, not thrown', async () => {
  for (const status of [400, 401, 404, 422, 500, 503]) {
    const { options } = mockFetch(() => json({ message: 'nope' }, status));
    const res = await requestJson('moyasar', { method: 'GET', url: 'https://api.example.test/x', headers: {} }, options);
    assert.equal(res.status, status);
    assert.deepEqual(res.body, { message: 'nope' });
  }
});

test('requestJson: a network error becomes GatewayError with status 0', async () => {
  const cause = new TypeError('fetch failed');
  const { options } = mockFetch(() => {
    throw cause;
  });
  await assert.rejects(
    requestJson('tap', { method: 'GET', url: 'https://api.example.test/x', headers: {} }, options),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError);
      assert.equal(err.gateway, 'tap');
      assert.equal(err.status, 0);
      assert.match(err.message, /request failed: fetch failed/);
      assert.equal(err.cause, cause);
      return true;
    }
  );
});

test('requestJson: a timeout error becomes GatewayError with status 0', async () => {
  const { options } = mockFetch(() => {
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  });
  await assert.rejects(
    requestJson('paymob', { method: 'GET', url: 'https://api.example.test/x', headers: {} }, options),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError);
      assert.equal(err.status, 0);
      assert.match(err.message, /timed out after 1000 ms/);
      return true;
    }
  );
});

test('requestJson: a request that never answers is aborted by timeoutMs', async () => {
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error('no signal was passed to fetch'));
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason));
    })) as typeof fetch;
  // AbortSignal.timeout() uses an unref'd timer, so nothing else would keep the process alive
  // while this test waits. This interval does, and is cleared when the test ends.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(
      requestJson('moyasar', { method: 'GET', url: 'https://api.example.test/x', headers: {} }, { fetch: fetchImpl, timeoutMs: 20 }),
      (err: unknown) => err instanceof GatewayError && err.status === 0 && /timed out after 20 ms/.test(err.message)
    );
  } finally {
    clearInterval(keepAlive);
  }
});

test('requestJson: a redirect is a GatewayError, and is not followed', async () => {
  const { options, calls } = mockFetch(
    () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.test/' } })
  );
  await assert.rejects(
    requestJson('moyasar', { method: 'POST', url: 'https://api.example.test/x', headers: { Authorization: 'k' }, body: {} }, options),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError);
      assert.equal(err.status, 302);
      assert.match(err.message, /unexpected redirect/);
      return true;
    }
  );
  assert.equal(calls.length, 1);
});

test('joinUrl: handles slashes on either side', () => {
  assert.equal(joinUrl('https://api.test', 'v1/x'), 'https://api.test/v1/x');
  assert.equal(joinUrl('https://api.test/', 'v1/x'), 'https://api.test/v1/x');
  assert.equal(joinUrl('https://api.test', '/v1/x'), 'https://api.test/v1/x');
  assert.equal(joinUrl('https://api.test//', '//v1/x'), 'https://api.test/v1/x');
  assert.equal(joinUrl('https://api.test/base', 'x'), 'https://api.test/base/x');
});

test('getHeader: matches names without regard to case', () => {
  const headers = { 'X-Signature': 'abc', 'content-type': 'application/json' };
  assert.equal(getHeader(headers, 'x-signature'), 'abc');
  assert.equal(getHeader(headers, 'X-SIGNATURE'), 'abc');
  assert.equal(getHeader(headers, 'Content-Type'), 'application/json');
});

test('getHeader: arrays give the first value, missing gives undefined', () => {
  assert.equal(getHeader({ 'x-a': ['one', 'two'] }, 'x-a'), 'one');
  assert.equal(getHeader({ 'x-a': undefined }, 'x-a'), undefined);
  assert.equal(getHeader({}, 'x-a'), undefined);
  assert.equal(getHeader({ 'x-a': [] }, 'x-a'), undefined);
});

test('bodyText: strings pass through and bytes are decoded as UTF-8', () => {
  assert.equal(bodyText('{"a":1}'), '{"a":1}');
  assert.equal(bodyText(new TextEncoder().encode('{"name":"سارة"}')), '{"name":"سارة"}');
  assert.equal(bodyText(Buffer.from('abc')), 'abc');
});

test('safeEqual: equal, different, different length, empty and non-ASCII', () => {
  assert.equal(safeEqual('abc123', 'abc123'), true);
  assert.equal(safeEqual('abc123', 'abc124'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual('', 'a'), false);
  assert.equal(safeEqual('سارة', 'سارة'), true);
  assert.equal(safeEqual('سارة', 'سارا'), false);
});

test('requestJson: a timeout while the body is read becomes GatewayError status 0', async () => {
  const fetchImpl = (async () =>
    ({
      status: 200,
      text: async () => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }
    }) as unknown as Response) as typeof fetch;
  const options: ResolvedClientOptions = { fetch: fetchImpl, timeoutMs: 50 };
  await assert.rejects(
    requestJson('moyasar', { method: 'GET', url: 'https://api.example.test/x', headers: {} }, options),
    (err: unknown) => err instanceof GatewayError && err.status === 0 && /timed out after 50 ms/.test(err.message)
  );
});
