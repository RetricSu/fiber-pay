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

  it('supports node_info, lsp_get_status, revokeTokens, and custom handlers', async () => {
    const token = await register();

    const info = await rpc(node.url, 'node_info', {}, node.operatorToken);
    expect(info.status).toBe(200);
    expect(info.body.result).toMatchObject({
      default_funding_lock_script: expect.objectContaining({ hash_type: 'type' }),
      auto_accept_channel_ckb_funding_amount: expect.stringMatching(/^0x/),
    });

    const status = await rpc(node.url, 'lsp_get_status', {}, node.operatorToken);
    expect(status.status).toBe(200);
    expect(status.body.result).toMatchObject({ registered_tenants: '0x1', active_tenants: '0x1' });

    // Tenant token must not access operator-only node_info.
    const tenantInfo = await rpc(node.url, 'node_info', {}, token);
    expect(tenantInfo.status).toBe(401);

    // Revoking invalidates existing tenant tokens and updates active_tenants.
    node.revokeTokens();
    const afterRevoke = await rpc(node.url, 'list_channels', {}, token);
    expect(afterRevoke.status).toBe(401);
    const statusAfterRevoke = await rpc(node.url, 'lsp_get_status', {}, node.operatorToken);
    expect(statusAfterRevoke.body.result).toMatchObject({
      registered_tenants: '0x1',
      active_tenants: '0x0',
    });

    // Custom method overrides including sync throws.
    const customNode = await startMockLspNode({
      handlers: {
        list_channels: (_params, ctx) => ({ channels: [{ mockTenant: ctx.tenantId }] }),
        list_payments: () => {
          throw new Error('sync boom');
        },
      },
    });
    try {
      const reg = await rpc(
        customNode.url,
        'lsp_register_tenant',
        {
          root_signer_pubkey: PUBKEY,
          request_id: `0x${'02'.repeat(32)}`,
          signed_at: '0x1',
          signature: 'x',
        },
        customNode.operatorToken,
      );
      const customToken = (reg.body.result as { access_token: string }).access_token;
      const customChannels = await rpc(customNode.url, 'list_channels', {}, customToken);
      expect(customChannels.status).toBe(200);
      expect(customChannels.body.result).toMatchObject({
        channels: [{ mockTenant: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      });
      const syncErr = await rpc(customNode.url, 'list_payments', {}, customToken);
      expect(syncErr.status).toBe(200);
      expect(syncErr.body.error).toMatchObject({ code: -32000, message: 'sync boom' });
    } finally {
      await customNode.close();
    }
  });
});
