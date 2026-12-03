import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startMockLspNode, type MockLspNode } from '../src/testing/mock-lsp-node.js';

/**
 * Pin the mock's token lifecycle to fnn v0.11.0-rc1 semantics: credential
 * refresh (re-registration) issues a new access token while previously
 * issued tokens stay valid until their own expiry.
 */

const PUBKEY = `03${'ab'.repeat(32)}`;

async function rpc(
  url: string,
  method: string,
  params: Record<string, unknown>,
  token: string,
): Promise<{ status: number; body: { result?: unknown; error?: { code: number } } }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params: [params] }),
  });
  return { status: response.status, body: await response.json() };
}

describe('mock LSP node token lifecycle', () => {
  let node: MockLspNode;

  beforeEach(async () => {
    node = await startMockLspNode();
  });

  afterEach(async () => {
    await node.close();
  });

  async function register(): Promise<string> {
    const { body } = await rpc(
      node.url,
      'lsp_register_tenant',
      {
        root_signer_pubkey: PUBKEY,
        request_id: `0x${'01'.repeat(32)}`,
        signed_at: '0x1',
        signature: 'x',
      },
      node.operatorToken,
    );
    const result = body.result as { access_token: string; tenant: { tenant_id: string } };
    expect(result.tenant.tenant_id).toMatch(/^[0-9a-f]{64}$/);
    return result.access_token;
  }

  it('keeps previously issued tokens valid after a refresh', async () => {
    const first = await register();
    const second = await register();
    expect(second).not.toBe(first);

    for (const token of [first, second]) {
      const { status, body } = await rpc(node.url, 'list_channels', {}, token);
      expect(status).toBe(200);
      expect(body.result).toEqual({ channels: [] });
    }
  });

  it('rejects unknown and missing tokens', async () => {
    await register();
    const bogus = await rpc(node.url, 'list_channels', {}, 'tenant-bogus');
    expect(bogus.status).toBe(401);
    const missing = await fetch(node.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'list_channels', params: [{}] }),
    });
    expect(missing.status).toBe(401);
  });
});
