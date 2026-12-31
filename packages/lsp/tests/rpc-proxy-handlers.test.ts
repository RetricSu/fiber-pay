import { describe, expect, it, vi } from 'vitest';
import {
  createCkbRpcProxyHandler,
  createLspRpcProxyHandler,
  DEFAULT_CKB_PROXY_METHODS,
  DEFAULT_LSP_PROXY_METHODS,
} from '../src/server/index.js';

const ORIGIN = 'https://wallet.example';

function rpcRequest(
  body: unknown,
  options: { origin?: string; authorization?: string; contentType?: string; method?: string } = {},
) {
  const headers = new Headers();
  if (options.origin !== undefined) headers.set('origin', options.origin);
  else headers.set('origin', ORIGIN);
  if (options.contentType !== undefined) headers.set('content-type', options.contentType);
  else headers.set('content-type', 'application/json');
  if (options.authorization) headers.set('authorization', options.authorization);
  return new Request(`${ORIGIN}/api/rpc`, {
    method: options.method ?? 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('createLspRpcProxyHandler', () => {
  it('forwards allowlisted tenant RPC methods with Bearer token and blocks operator token', async () => {
    const upstreamFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: { echoedAuth: (init?.headers as Record<string, string>).authorization },
      });
    }) as unknown as typeof fetch;

    const proxy = createLspRpcProxyHandler({
      rpcUrl: 'https://lsp-internal.example/rpc',
      origin: ORIGIN,
      forbiddenTokens: 'operator-secret',
      fetch: upstreamFetch,
    });

    // Allowed method with tenant token succeeds.
    const ok = await proxy(
      rpcRequest(
        { jsonrpc: '2.0', id: 1, method: DEFAULT_LSP_PROXY_METHODS[0], params: [] },
        { authorization: 'Bearer tenant-token-123' },
      ),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.json()).toMatchObject({ result: { echoedAuth: 'Bearer tenant-token-123' } });

    // Disallowed operator method is rejected with 403.
    const disallowed = await proxy(
      rpcRequest(
        { jsonrpc: '2.0', id: 2, method: 'lsp_register_tenant', params: [] },
        { authorization: 'Bearer tenant-token-123' },
      ),
    );
    expect(disallowed.status).toBe(403);

    // Missing Bearer token rejected with 401.
    const unauth = await proxy(
      rpcRequest({ jsonrpc: '2.0', id: 3, method: 'list_channels', params: [] }),
    );
    expect(unauth.status).toBe(401);

    // Operator token rejected with 401 (never forwarded).
    const operatorAttempt = await proxy(
      rpcRequest(
        { jsonrpc: '2.0', id: 4, method: 'list_channels', params: [] },
        { authorization: 'Bearer operator-secret' },
      ),
    );
    expect(operatorAttempt.status).toBe(401);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects cross-origin, malformed, oversized requests and redacts upstream errors', async () => {
    const onError = vi.fn();
    const failingFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED internal-host')) as unknown as typeof fetch;
    const proxy = createLspRpcProxyHandler({
      rpcUrl: 'https://lsp-internal.example/rpc',
      origin: ORIGIN,
      maxBodyBytes: 128,
      onError,
      fetch: failingFetch,
    });

    expect(
      (
        await proxy(
          rpcRequest(
            { jsonrpc: '2.0', id: 1, method: 'list_channels', params: [] },
            { origin: 'https://evil.example', authorization: 'Bearer t' },
          ),
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await proxy(
          rpcRequest(
            { jsonrpc: '2.0', id: 1, method: 'list_channels', params: ['x'.repeat(200)] },
            { authorization: 'Bearer t' },
          ),
        )
      ).status,
    ).toBe(400);

    const errRes = await proxy(
      rpcRequest(
        { jsonrpc: '2.0', id: 1, method: 'list_channels', params: [] },
        { authorization: 'Bearer t' },
      ),
    );
    expect(errRes.status).toBe(502);
    expect(await errRes.json()).toEqual({ error: 'RPC upstream is unavailable' });
    expect(onError).toHaveBeenCalledTimes(1);

    // Upstream 5xx error bodies must be redacted, while 401 is preserved for SDK auth refresh.
    const statusFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('<html>internal stack trace</html>', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: 'expired' }, { status: 401 })) as unknown as typeof fetch;
    const statusProxy = createLspRpcProxyHandler({
      rpcUrl: 'https://lsp-internal.example/rpc',
      origin: ORIGIN,
      onError,
      fetch: statusFetch,
    });
    const fiveOhThree = await statusProxy(
      rpcRequest(
        { jsonrpc: '2.0', id: 1, method: 'list_channels', params: [] },
        { authorization: 'Bearer t' },
      ),
    );
    expect(fiveOhThree.status).toBe(502);
    expect(await fiveOhThree.json()).toEqual({ error: 'RPC upstream is unavailable' });

    const fourOhOne = await statusProxy(
      rpcRequest(
        { jsonrpc: '2.0', id: 1, method: 'list_channels', params: [] },
        { authorization: 'Bearer t' },
      ),
    );
    expect(fourOhOne.status).toBe(401);
  });
});

describe('createCkbRpcProxyHandler', () => {
  it('forwards allowlisted read-only CKB methods, strips browser auth, injects server headers, and redacts non-2xx upstream errors', async () => {
    let seenHeaders: Headers | undefined;
    const onError = vi.fn();
    const upstreamFetch = vi
      .fn()
      .mockImplementationOnce(async (_url: string | URL | Request, init?: RequestInit) => {
        seenHeaders = new Headers(init?.headers);
        return Response.json({ jsonrpc: '2.0', id: 1, result: { median_time: '0x1' } });
      })
      .mockResolvedValueOnce(
        new Response('invalid api key: server-key', { status: 401 }),
      ) as unknown as typeof fetch;

    const proxy = createCkbRpcProxyHandler({
      rpcUrl: 'https://ckb-internal.example',
      origin: [ORIGIN, 'https://alt.wallet.example'],
      headers: { 'x-api-key': 'server-key', 'Content-Type': 'text/plain' },
      onError,
      fetch: upstreamFetch,
    });

    const ok = await proxy(
      rpcRequest(
        { jsonrpc: '2.0', id: 1, method: DEFAULT_CKB_PROXY_METHODS[1], params: [] },
        { origin: 'https://alt.wallet.example', authorization: 'Bearer browser-secret' },
      ),
    );
    expect(ok.status).toBe(200);
    expect(seenHeaders?.get('x-api-key')).toBe('server-key');
    expect(seenHeaders?.get('content-type')).toBe('application/json');
    expect(seenHeaders?.get('authorization')).toBeNull();

    // Non-2xx from CKB upstream (e.g. 401 API-key error) must be redacted to 502.
    const redacted = await proxy(
      rpcRequest({ jsonrpc: '2.0', id: 3, method: DEFAULT_CKB_PROXY_METHODS[1], params: [] }),
    );
    expect(redacted.status).toBe(502);
    expect(await redacted.json()).toEqual({ error: 'RPC upstream is unavailable' });
    expect(onError).toHaveBeenCalledTimes(1);

    // Non-read-only methods must be blocked.
    const blocked = await proxy(
      rpcRequest({ jsonrpc: '2.0', id: 2, method: 'send_transaction', params: [] }),
    );
    expect(blocked.status).toBe(403);
    expect(upstreamFetch).toHaveBeenCalledTimes(2);
  });

  it('supports opt-in CORS preflight and response headers on RPC proxy handlers', async () => {
    const upstreamFetch = vi.fn(async () =>
      Response.json({ jsonrpc: '2.0', id: 1, result: { channels: [] } }),
    ) as unknown as typeof fetch;

    const lspProxy = createLspRpcProxyHandler({
      rpcUrl: 'https://lsp-internal.example/rpc',
      origin: 'https://app.example',
      cors: true,
      fetch: upstreamFetch,
    });
    const preflight = await lspProxy(
      new Request('https://api.example/api/lsp/rpc', {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example' },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');

    const postRes = await lspProxy(
      rpcRequest(
        { jsonrpc: '2.0', id: 1, method: 'list_channels', params: [] },
        { origin: 'https://app.example', authorization: 'Bearer tenant-1' },
      ),
    );
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get('access-control-allow-origin')).toBe('https://app.example');

    // CKB proxy CORS omits authorization by default and rejects invalid header names.
    const ckbProxy = createCkbRpcProxyHandler({
      rpcUrl: 'https://ckb-internal.example',
      origin: 'https://app.example',
      cors: true,
      fetch: upstreamFetch,
    });
    const ckbPreflight = await ckbProxy(
      new Request('https://api.example/api/ckb', {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example' },
      }),
    );
    expect(ckbPreflight.status).toBe(204);
    expect(ckbPreflight.headers.get('access-control-allow-headers')).toBe('content-type');
    expect(() =>
      createCkbRpcProxyHandler({
        rpcUrl: 'https://ckb-internal.example',
        origin: 'https://app.example',
        cors: true,
        corsAllowHeaders: ['*'],
      }),
    ).toThrow(/Invalid CORS header name/);
  });
});
