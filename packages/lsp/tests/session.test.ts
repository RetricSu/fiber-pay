import type { fiberlsp } from 'fiber-lsp-sdk';
import type { FiberLspConfig, TenantInfo } from 'fiber-lsp-sdk';
import { describe, expect, it, vi } from 'vitest';
import { connectTenant } from '../src/session.js';

const NETWORK = {
  currency: 'Fibd',
  fundingLock: { code_hash: `0x${'5e'.repeat(32)}`, hash_type: 'type', args: '0x' },
  commitmentLock: { code_hash: `0x${'5e'.repeat(32)}`, hash_type: 'type', args: '0x' },
  commitmentCellDeps: 1,
  epochDurationMs: 4000,
  minimumShutdownFee: 1000n,
  fundingCellDeps: [],
} as const;

function config(overrides: Partial<FiberLspConfig> = {}): FiberLspConfig {
  return {
    rpcUrl: 'http://127.0.0.1:21716',
    nodePublicKey: `02${'11'.repeat(32)}`,
    network: structuredClone(NETWORK) as FiberLspConfig['network'],
    ...overrides,
  };
}

function tenant(id: string, fiberLsp: FiberLspConfig, status = 'available'): TenantInfo {
  return {
    tenantId: id,
    publicKey: `03${'22'.repeat(32)}`,
    fiberLsp,
    ready: true,
    credentialStatus: status as TenantInfo['credentialStatus'],
    createdAt: 1,
    updatedAt: 1,
  };
}

function fakeLsp(tenants: TenantInfo[]) {
  const calls = {
    setWebSocketUrl: [] as [string, string | undefined][],
    setup: [] as Record<string, unknown>[],
  };
  const lsp = {
    listTenants: () => Promise.resolve(tenants),
    setWebSocketUrl: (id: string, wsUrl?: string) => {
      calls.setWebSocketUrl.push([id, wsUrl]);
      return Promise.resolve(tenants[0]);
    },
    setup: (setupConfig: Record<string, unknown>) => {
      calls.setup.push(setupConfig);
      const id = (setupConfig.tenantId as string) ?? 'new-tenant';
      return Promise.resolve(tenant(id, config()));
    },
    createClient: (id: string) => ({ tenantId: id, cleanup: vi.fn().mockResolvedValue(undefined) }),
  } as unknown as fiberlsp;
  return { lsp, calls };
}

const registration = { register: vi.fn() };

describe('connectTenant', () => {
  it('matches the full LSP binding, not just the currency', async () => {
    const other = tenant('a'.repeat(64), config({ rpcUrl: 'http://other:1' }));
    const { lsp, calls } = fakeLsp([other]);
    const session = await connectTenant(lsp, { fiberLsp: config(), registration });
    expect(session.restored).toBe(false);
    expect(calls.setup[0]).not.toHaveProperty('tenantId');
  });

  it('treats a different network as a different binding even on the same node', async () => {
    const stored = tenant('a'.repeat(64), config());
    const { lsp, calls } = fakeLsp([stored]);
    const supplied = config();
    supplied.network.epochDurationMs = 8000;
    const session = await connectTenant(lsp, { fiberLsp: supplied, registration });
    expect(session.restored).toBe(false);
    expect(calls.setup[0]).not.toHaveProperty('tenantId');
  });

  it('rejects ambiguous bindings and asks for an explicit tenantId', async () => {
    const a = tenant('a'.repeat(64), config());
    const b = tenant('b'.repeat(64), config());
    const { lsp } = fakeLsp([a, b]);
    await expect(connectTenant(lsp, { fiberLsp: config(), registration })).rejects.toThrow(
      /Multiple stored tenants/,
    );
  });

  it('updates a changed wsUrl via setWebSocketUrl before setup', async () => {
    const stored = tenant('a'.repeat(64), config({ wsUrl: 'ws://old:21717' }));
    const { lsp, calls } = fakeLsp([stored]);
    const session = await connectTenant(lsp, {
      fiberLsp: config({ wsUrl: 'ws://new:21717' }),
      registration,
    });
    expect(session.restored).toBe(true);
    expect(calls.setWebSocketUrl).toEqual([['a'.repeat(64), 'ws://new:21717']]);
    expect(calls.setup[0]).toMatchObject({ tenantId: 'a'.repeat(64), refresh: false });
  });

  it('refreshes in place when the credential is not available', async () => {
    const stored = tenant('a'.repeat(64), config(), 'refreshRequired');
    const { lsp, calls } = fakeLsp([stored]);
    await connectTenant(lsp, { fiberLsp: config(), registration });
    expect(calls.setup[0]).toMatchObject({ refresh: true });
  });

  it('throws for an explicit unknown tenantId', async () => {
    const { lsp } = fakeLsp([]);
    await expect(
      connectTenant(lsp, { fiberLsp: config(), registration, tenantId: 'f'.repeat(64) }),
    ).rejects.toThrow(/Unknown tenantId/);
  });

  it('fails a conflicting explicit tenantId BEFORE any wsUrl side effect', async () => {
    const stored = tenant('a'.repeat(64), config({ rpcUrl: 'http://other:1', wsUrl: 'ws://old' }));
    const { lsp, calls } = fakeLsp([stored]);
    await expect(
      connectTenant(lsp, {
        fiberLsp: config({ wsUrl: 'ws://new' }),
        registration,
        tenantId: 'a'.repeat(64),
      }),
    ).rejects.toThrow(/bound to a different LSP or network/);
    expect(calls.setWebSocketUrl).toEqual([]); // no mutation on a failing call
    expect(calls.setup).toEqual([]);
  });

  it('throws structured FiberLspError codes for session mismatches', async () => {
    const a = tenant('a'.repeat(64), config());
    const b = tenant('b'.repeat(64), config());
    await expect(
      connectTenant(fakeLsp([]).lsp, { fiberLsp: config(), registration, tenantId: 'f'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      connectTenant(fakeLsp([a, b]).lsp, { fiberLsp: config(), registration }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      connectTenant(fakeLsp([a]).lsp, {
        fiberLsp: config({ rpcUrl: 'http://other:1' }),
        registration,
        tenantId: a.tenantId,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('supports forceRefresh and close() / asyncDispose cleanup', async () => {
    const stored = tenant('a'.repeat(64), config(), 'available');
    const { lsp, calls } = fakeLsp([stored]);
    const session = await connectTenant(lsp, {
      fiberLsp: config(),
      registration,
      forceRefresh: true,
    });
    expect(calls.setup[0]).toMatchObject({ tenantId: stored.tenantId, refresh: true });
    await session.close();
    expect(session.client.cleanup).toHaveBeenCalledTimes(1);

    const asyncDispose = Reflect.get(Symbol, 'asyncDispose');
    if (typeof asyncDispose === 'symbol') {
      const disposeFn = Reflect.get(session, asyncDispose) as () => Promise<void>;
      await disposeFn();
      expect(session.client.cleanup).toHaveBeenCalledTimes(2);
    }
  });
});
