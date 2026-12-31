import assert from 'node:assert/strict';
import {
  type ConfirmationRequest,
  type ConnectionInfo,
  type CreateFiberLspOptions,
  FiberLspError,
  type Script,
  type TenantRegistration,
} from '@fiber-pay/lsp';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type UseHostedLspOptions, useHostedLsp } from '../src/use-hosted-lsp.js';

const mocks = vi.hoisted(() => ({
  create: vi.fn((options: CreateFiberLspOptions) => ({
    options,
    setup: mocks.setup,
  })),
  setup: vi.fn(async (config: { tenantId?: string; refresh?: boolean }) => {
    if (config.refresh) {
      mocks.client.credentialsChanged();
    }
    return {
      tenantId: config.tenantId ?? 'browser-tenant',
      credentialStatus: 'available',
      updatedAt: 2,
    };
  }),
  connectTenant: vi.fn(async (_lsp: unknown, opts: { tenantId?: string }) => ({
    client: mocks.client,
    tenant: { tenantId: opts.tenantId ?? 'browser-tenant', credentialStatus: 'available', updatedAt: 1 },
    restored: false,
    close: async () => mocks.client.cleanup(),
  })),
  describeConfirmation: vi.fn((request: ConfirmationRequest, opts?: Record<string, unknown>) => ({
    title: `Confirm ${request.kind}`,
    fields: [{ label: 'Hosted LSP', value: String(opts?.lspPublicKey ?? '') }],
    warning: 'Check details',
  })),
  lock: vi.fn(),
  close: vi.fn(),
  client: {
    cleanup: vi.fn(async () => {}),
    credentialsChanged: vi.fn(),
    on: vi.fn(),
  },
}));

vi.mock('@fiber-pay/lsp', () => ({
  BrowserStorage: class {
    private listeners = new Set<() => void>();

    async unlock() {}

    lock(broadcast = true) {
      mocks.lock(broadcast);
      for (const listener of this.listeners) listener();
    }

    async close() {
      this.lock();
      mocks.close();
    }

    onLock(listener: () => void) {
      this.listeners.add(listener);
      return () => {
        this.listeners.delete(listener);
      };
    }

    withLock<T>(_name: string, action: () => Promise<T>): Promise<T> {
      return action();
    }
  },
  connectTenant: mocks.connectTenant,
  createFiberLsp: mocks.create,
  describeConfirmation: mocks.describeConfirmation,
  FiberLspError: class extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
  FiberLspEvent: { ConnectionChanged: 'connectionChanged', Error: 'error' },
}));

const timeoutMs = 1000;
const script = { code_hash: '0x01', hash_type: 'type', args: '0x' } satisfies Script;
const options: UseHostedLspOptions = {
  storageName: 'test-wallet',
  confirmationTimeoutMs: timeoutMs,
  commitmentAsset: 'ckb',
  fiberLsp: {
    rpcUrl: 'https://lsp.example',
    nodePublicKey: 'test-key',
    network: {
      currency: 'Fibd',
      fundingLock: script,
      commitmentLock: script,
      commitmentCellDeps: 1,
      epochDurationMs: 1000,
      minimumShutdownFee: 1000n,
      fundingCellDeps: [],
    },
  },
  chain: {
    getCell: async () => null,
    getLiveCell: async () => null,
    getTransaction: async () => null,
  },
};
const registration: TenantRegistration = {
  register: async () => {
    throw new Error('Unexpected registration in hook tests');
  },
};
const request: ConfirmationRequest = {
  kind: 'sign',
  tenantId: 'browser-tenant',
  channelId: '0x01',
  details: { requestId: '0x02' },
};

async function startWallet(override?: Partial<UseHostedLspOptions>) {
  const hook = renderHook(
    (props: UseHostedLspOptions) => useHostedLsp(props),
    { initialProps: { ...options, ...override } },
  );
  await act(async () => {
    expect(await hook.result.current.unlock('test-password', registration)).toBe(true);
  });
  return hook;
}

function askForApproval() {
  const createOpts = mocks.create.mock.lastCall?.[0];
  assert(createOpts);
  let answer: boolean | Promise<boolean> | undefined;
  act(() => {
    answer = createOpts.onConfirm(request);
  });
  assert(answer !== undefined);
  return answer;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
});

describe('useHostedLsp approvals', () => {
  it('settles a decline once, precomputes confirmation summary, and preserves paused state until resume', async () => {
    const { result } = await startWallet();
    const response = askForApproval();
    const confirmation = result.current.confirmation;
    assert(confirmation);
    expect(confirmation.request).toEqual(request);
    expect(confirmation.summary).toEqual({
      title: 'Confirm sign',
      fields: [{ label: 'Hosted LSP', value: 'test-key' }],
      warning: 'Check details',
    });
    expect(mocks.describeConfirmation).toHaveBeenCalledWith(request, {
      lspPublicKey: 'test-key',
      commitmentAsset: 'ckb',
    });

    act(() => confirmation.reject());
    await expect(response).resolves.toBe(false);
    expect(result.current.confirmation).toBeNull();
    expect(result.current.confirmationOutcome).toBe('rejected');
    expect(result.current.connection).toBe('paused');

    act(() => confirmation.approve());
    expect(result.current.confirmationOutcome).toBe('rejected');

    act(() => result.current.resume());
    expect(result.current.connection).toBe('connecting');
    expect(mocks.client.credentialsChanged).toHaveBeenCalledTimes(1);
  });

  it('expires an unanswered approval and ignores a stale click during the next request', async () => {
    const { result } = await startWallet();
    const response = askForApproval();
    const stale = result.current.confirmation;
    assert(stale);
    await act(() => vi.advanceTimersByTimeAsync(timeoutMs));

    await expect(response).resolves.toBe(false);
    expect(result.current.confirmationOutcome).toBe('expired');

    const nextResponse = askForApproval();
    const current = result.current.confirmation;
    assert(current);
    act(() => stale.approve());
    expect(result.current.confirmation).toBe(current);
    act(() => current.approve());
    await expect(nextResponse).resolves.toBe(true);
  });

  it('refuses approval past the deadline even when the timer has not fired', async () => {
    const { result } = await startWallet();
    const response = askForApproval();
    const confirmation = result.current.confirmation;
    assert(confirmation);
    vi.setSystemTime(confirmation.expiresAt + 1);

    expect(result.current.confirmation).toBe(confirmation);
    act(() => confirmation.approve());
    await expect(response).resolves.toBe(false);
    expect(result.current.confirmationOutcome).toBe('expired');
  });

  it('interrupts approvals on a cross-tab lock and closes without rebroadcasting', async () => {
    const { result } = await startWallet();
    const response = askForApproval();
    const wallet = result.current.wallet;
    assert(wallet);
    const { storage } = wallet;
    const stale = result.current.confirmation;
    assert(stale);

    await act(async () => {
      storage.lock(false);
    });
    await expect(response).resolves.toBe(false);
    expect(result.current.wallet).toBeNull();
    expect(result.current.status).toBe('locked');
    expect(result.current.confirmationOutcome).toBe('interrupted');
    expect(mocks.client.cleanup).toHaveBeenCalledTimes(1);
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(mocks.lock.mock.calls.every(([broadcast]) => broadcast === false)).toBe(true);

    act(() => stale.approve());
    expect(result.current.confirmationOutcome).toBe('interrupted');
  });

  it('still reports disconnection after suppressing a background socket connecting event', async () => {
    const { result } = await startWallet();
    const connectionListener = mocks.client.on.mock.calls.find(
      ([name]) => name === 'connectionChanged',
    );
    assert(connectionListener);
    const [, notify] = connectionListener;
    const emit = (state: ConnectionInfo['state']) =>
      act(() => notify({ tenantId: 'browser-tenant', state }));

    emit('connected');
    emit('connecting');
    expect(result.current.connection).toBe('connected');
    emit('disconnected');
    expect(result.current.connection).toBe('disconnected');
  });

  it('forwards tenantId, supports in-session refreshCredential, and keeps callback refs stable', async () => {
    const hook = await startWallet({ tenantId: 'explicit-tenant' });
    expect(mocks.connectTenant).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: 'explicit-tenant' }),
    );
    expect(hook.result.current.wallet?.tenant.tenantId).toBe('explicit-tenant');

    const { unlock, lock, resume, refreshCredential } = hook.result.current;
    hook.rerender({ ...options, tenantId: 'explicit-tenant', confirmationTimeoutMs: 2000 });
    expect(hook.result.current.unlock).toBe(unlock);
    expect(hook.result.current.lock).toBe(lock);
    expect(hook.result.current.resume).toBe(resume);
    expect(hook.result.current.refreshCredential).toBe(refreshCredential);

    const newReg: TenantRegistration = { register: vi.fn() };
    await act(async () => {
      expect(await hook.result.current.refreshCredential(newReg)).toBe(true);
    });
    expect(mocks.setup).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'explicit-tenant',
        registration: newReg,
        refresh: true,
      }),
    );
    expect(hook.result.current.wallet?.tenant.updatedAt).toBe(2);
    // `lsp.setup({ refresh: true })` (finishRegistration) calls credentialsChanged once;
    // the hook must not issue a redundant second credentialsChanged() call.
    expect(mocks.client.credentialsChanged).toHaveBeenCalledTimes(1);

    // Refresh failure surfaces error and structured errorCode for FiberLspError, and null for generic Error.
    mocks.setup.mockRejectedValueOnce(new FiberLspError('AUTH', 'invalid enrollment code'));
    await act(async () => {
      expect(await hook.result.current.refreshCredential(newReg)).toBe(false);
    });
    expect(hook.result.current.error).toBe('invalid enrollment code');
    expect(hook.result.current.errorCode).toBe('AUTH');

    // Non-SDK error with arbitrary .code must not leak into typed errorCode.
    mocks.setup.mockRejectedValueOnce(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
    await act(async () => {
      expect(await hook.result.current.refreshCredential(newReg)).toBe(false);
    });
    expect(hook.result.current.error).toBe('socket reset');
    expect(hook.result.current.errorCode).toBeNull();

    // Resume clears error and errorCode.
    act(() => hook.result.current.resume());
    expect(hook.result.current.error).toBeNull();
    expect(hook.result.current.errorCode).toBeNull();

    // Locked wallet refuses refreshCredential cleanly.
    act(() => hook.result.current.lock());
    await act(async () => {
      expect(await hook.result.current.refreshCredential(newReg)).toBe(false);
    });
  });
});
