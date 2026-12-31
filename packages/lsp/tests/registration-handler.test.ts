import type { RegisterLspTenantParams, RegisterLspTenantResult } from 'fiber-lsp-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createTenantRegistrationHandler } from '../src/server/index.js';

const origin = 'https://wallet.example';
const proof: RegisterLspTenantParams = {
  root_signer_pubkey: `02${'1'.repeat(64)}`,
  signature: '2'.repeat(128),
  request_id: `0x${'3'.repeat(64)}`,
  signed_at: '0x1',
};
const result: RegisterLspTenantResult = {
  access_token: 'tenant-token',
  expires_at_ms: '0x2',
  tenant: {
    tenant_id: '4'.repeat(64),
    root_signer_pubkey: proof.root_signer_pubkey,
    invoice_pubkey: proof.root_signer_pubkey,
    channels: [],
    runtime_status: 'active',
    created_at: '0x1',
  },
};

function request(
  body = JSON.stringify(proof),
  requestOrigin = origin,
  contentType = 'application/json',
) {
  return new Request(`${origin}/api/lsp/register`, {
    method: 'POST',
    headers: { origin: requestOrigin, 'content-type': contentType },
    body,
  });
}

describe('createTenantRegistrationHandler', () => {
  it('checks ownership before forwarding a canonical proof and returns an uncached tenant credential', async () => {
    const authorize = vi.fn().mockResolvedValue(true);
    const register = vi.fn().mockResolvedValue(result);
    const handler = createTenantRegistrationHandler({
      origin,
      registration: { register },
      authorize,
    });
    const incoming = request();
    const response = await handler(incoming);
    expect(authorize).toHaveBeenCalledExactlyOnceWith(incoming, proof);
    expect(register).toHaveBeenCalledExactlyOnceWith(proof);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(result);
  });

  it('never forwards cross-origin, untrusted, malformed or oversized requests', async () => {
    const register = vi.fn();
    const authorize = vi.fn().mockResolvedValue(false);
    const handler = createTenantRegistrationHandler({
      origin,
      registration: { register },
      authorize,
    });
    expect((await handler(new Request(origin))).status).toBe(405);
    expect((await handler(request(undefined, 'https://other.example'))).status).toBe(403);
    expect((await handler(request(undefined, origin, 'text/plain'))).status).toBe(415);
    expect(
      (await handler(request(JSON.stringify({ ...proof, rpcUrl: 'https://other.example' }))))
        .status,
    ).toBe(400);
    expect(
      (await handler(request(JSON.stringify({ ...proof, signature: 'invalid' })))).status,
    ).toBe(400);
    expect((await handler(request(`${JSON.stringify(proof)}${' '.repeat(2000)}`))).status).toBe(
      400,
    );
    expect((await handler(request())).status).toBe(403);
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(register).not.toHaveBeenCalled();
  });

  it('redacts upstream transport errors and invokes onError hook', async () => {
    const upstreamError = new Error('privileged internal detail');
    const register = vi.fn().mockRejectedValue(upstreamError);
    const onError = vi.fn();
    const handler = createTenantRegistrationHandler({
      origin,
      registration: { register },
      authorize: () => true,
      onError,
    });
    const incoming = request();
    const response = await handler(incoming);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Tenant registration failed' });
    expect(onError).toHaveBeenCalledExactlyOnceWith(upstreamError, { request: incoming, proof });
  });

  it('supports multi-origin allowlists and custom authorize rejection status/message', async () => {
    const register = vi.fn().mockResolvedValue(result);
    const handler = createTenantRegistrationHandler({
      origin: [origin, 'https://preview.wallet.example'],
      registration: { register },
      authorize: (req) =>
        req.headers.get('origin') === 'https://preview.wallet.example'
          ? { allowed: true }
          : { allowed: false, status: 429, error: 'Too many registration attempts' },
    });

    const limited = await handler(request(undefined, origin));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'Too many registration attempts' });
    expect(register).not.toHaveBeenCalled();

    const allowed = await handler(request(undefined, 'https://preview.wallet.example'));
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBeNull();
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('supports opt-in CORS preflight and response headers while keeping default same-origin strict', async () => {
    const register = vi.fn().mockResolvedValue(result);

    // Default (cors: false) rejects OPTIONS with 405.
    const sameOriginHandler = createTenantRegistrationHandler({
      origin,
      registration: { register },
      authorize: () => true,
    });
    const defaultPreflight = await sameOriginHandler(
      new Request(`${origin}/api/lsp/register`, { method: 'OPTIONS', headers: { origin } }),
    );
    expect(defaultPreflight.status).toBe(405);
    expect(defaultPreflight.headers.get('access-control-allow-origin')).toBeNull();

    // Opt-in cors: true answers preflight for allowed origins and rejects unknown origins.
    const corsHandler = createTenantRegistrationHandler({
      origin: [origin, 'https://app.example'],
      cors: true,
      corsAllowHeaders: ['x-lsp-enrollment'],
      registration: { register },
      authorize: () => true,
    });
    const badPreflight = await corsHandler(
      new Request('https://api.example/api/lsp/register', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example' },
      }),
    );
    expect(badPreflight.status).toBe(403);

    const okPreflight = await corsHandler(
      new Request('https://api.example/api/lsp/register', {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example' },
      }),
    );
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(okPreflight.headers.get('vary')).toBe('Origin');
    expect(okPreflight.headers.get('access-control-allow-headers')).toContain('x-lsp-enrollment');

    const postRes = await corsHandler(request(undefined, 'https://app.example'));
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get('access-control-allow-origin')).toBe('https://app.example');
  });
});
