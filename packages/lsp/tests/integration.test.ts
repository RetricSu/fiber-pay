import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FiberLspEvent } from 'fiber-lsp-sdk';
import type { ChainProvider } from 'fiber-lsp-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileStorage } from '../src/file-storage.js';
import { createFiberLsp } from '../src/factory.js';
import { createOperatorTenantRegistration } from '../src/registration.js';
import { connectTenant } from '../src/session.js';
import { startMockLspNode, type MockLspNode } from '../src/testing/mock-lsp-node.js';

/**
 * Dogfood integration test: drives the REAL fiber-lsp-sdk (WASM signer,
 * storage CAS, recovery loop, RPC transport) against the mock LSP node over
 * real HTTP, with our FileStorage as the persistence layer. Only the
 * channel/payment protocol flows are out of scope — those need a live fnn
 * v0.11.0-rc1 devnet node.
 */

const chainThatMustNotBeCalled: ChainProvider = {
  getLiveCell: () => Promise.reject(new Error('chain provider must not be called')),
  getTransaction: () => Promise.reject(new Error('chain provider must not be called')),
  getCell: () => Promise.reject(new Error('chain provider must not be called')),
};

describe('tenant journey against a mock LSP node', () => {
  let node: MockLspNode;
  let dir: string;

  beforeEach(async () => {
    node = await startMockLspNode();
    dir = await mkdtemp(join(tmpdir(), 'fiber-lsp-it-'));
  });

  afterEach(async () => {
    await node.close();
    await rm(dir, { recursive: true, force: true });
  });

  function makeLsp() {
    return createFiberLsp({
      quiet: true,
      storage: new FileStorage({ dir, onUnlock: () => 'integration-test-password' }),
      chain: chainThatMustNotBeCalled,
      onConfirm: () => true,
      pollIntervalMs: 50,
    });
  }

  function registration() {
    return createOperatorTenantRegistration({ rpcUrl: node.url, token: node.operatorToken });
  }

  it('registers, connects, queries, restarts, and restores the tenant', async () => {
    const lsp = makeLsp();

    // Fresh registration + session bootstrap in one call.
    const session = await connectTenant(lsp, {
      fiberLsp: node.fiberLspConfig(),
      registration: registration(),
    });
    expect(session.restored).toBe(false);
    expect(session.tenant.ready).toBe(true);
    expect(session.tenant.credentialStatus).toBe('available');
    expect(session.tenant.tenantId).toMatch(/^[0-9a-f]{64}$/);

    // Background recovery runs against the mock node; queries return empty.
    const errors: unknown[] = [];
    session.client.on(FiberLspEvent.Error, (e) => errors.push(e));
    await expect(session.client.listChannels()).resolves.toEqual([]);
    await expect(session.client.listPayments()).resolves.toEqual([]);

    await session.client.cleanup();

    // Restart the "process": new storage + manager over the same directory.
    const lsp2 = makeLsp();
    const tenants = await lsp2.listTenants();
    expect(tenants).toHaveLength(1);
    expect(tenants[0]?.tenantId).toBe(session.tenant.tenantId);
    expect(tenants[0]?.credentialStatus).toBe('available');

    // Reconnect must reuse the stored tenant WITHOUT hitting registration.
    const registerSpy = vi.fn(() => {
      throw new Error('registration must not be called for a restored tenant');
    });
    const restored = await connectTenant(lsp2, {
      fiberLsp: node.fiberLspConfig(),
      registration: { register: registerSpy },
    });
    expect(restored.restored).toBe(true);
    expect(restored.tenant.tenantId).toBe(session.tenant.tenantId);
    expect(registerSpy).not.toHaveBeenCalled();
    await expect(restored.client.listChannels()).resolves.toEqual([]);
    await restored.client.cleanup();

    expect(errors).toEqual([]);
  }, 30_000);

  it('refreshes an expired credential in place on reconnect', async () => {
    await node.close();
    node = await startMockLspNode({ tokenTtlMs: 1 }); // tokens expire immediately
    const lsp = makeLsp();
    const first = await connectTenant(lsp, {
      fiberLsp: node.fiberLspConfig(),
      registration: registration(),
    });
    await first.client.cleanup();
    expect(first.tenant.credentialStatus).toBe('available');

    // A fresh manager sees the credential as expired and must refresh it
    // through registration, keeping the same tenant identity.
    const lsp2 = makeLsp();
    const refreshed = await connectTenant(lsp2, {
      fiberLsp: node.fiberLspConfig(),
      registration: registration(),
    });
    expect(refreshed.restored).toBe(true);
    expect(refreshed.tenant.tenantId).toBe(first.tenant.tenantId);
    expect(refreshed.tenant.credentialStatus).toBe('available');
    await refreshed.client.cleanup();
  }, 30_000);

  it('rejects the wrong storage password on reopen', async () => {
    const lsp = makeLsp();
    const session = await connectTenant(lsp, {
      fiberLsp: node.fiberLspConfig(),
      registration: registration(),
    });
    await session.client.cleanup();

    const wrong = createFiberLsp({
      quiet: true,
      storage: new FileStorage({ dir, onUnlock: () => 'wrong-password' }),
      chain: chainThatMustNotBeCalled,
      onConfirm: () => true,
    });
    await expect(wrong.listTenants()).resolves.toHaveLength(1); // records are plaintext
    await expect(
      wrong.setup({
        tenantId: session.tenant.tenantId,
        fiberLsp: node.fiberLspConfig(),
        registration: registration(),
        refresh: true, // forces root-key access
      }),
    ).rejects.toMatchObject({ code: 'AUTH' });
  }, 30_000);
});
