import {
  type ChannelInfo,
  type FiberLspClient,
  FiberLspEvent,
  type PaymentInfo,
} from '@fiber-pay/lsp';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useHostedLspActivity } from '../src/use-hosted-lsp-activity.js';

type Listener = (value: unknown) => void;

function fakeClient(tenantId = 't1') {
  const listeners = new Map<string, Set<Listener>>();
  const state = {
    channels: [] as ChannelInfo[],
    payments: [] as PaymentInfo[],
  };
  const listChannels = vi.fn(async () => state.channels);
  const listPayments = vi.fn(async () => state.payments);
  const client = {
    tenantId,
    listChannels,
    listPayments,
    on(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => set.delete(listener);
    },
  } as unknown as FiberLspClient;
  const emit = (event: FiberLspEvent, value: unknown) => {
    for (const listener of listeners.get(event) ?? []) listener(value);
  };
  return { client, state, emit, listChannels, listPayments };
}

function makeChannel(partial: Partial<ChannelInfo> = {}): ChannelInfo {
  return {
    tenantId: 't1',
    operationId: 'ch-1',
    channelId: `0x${'11'.repeat(32)}`,
    state: 'ChannelReady',
    ready: true,
    closed: false,
    localBalance: 100n,
    remoteBalance: 200n,
    version: 1,
    ...partial,
  };
}

function makePayment(partial: Partial<PaymentInfo> = {}): PaymentInfo {
  return {
    tenantId: 't1',
    operationId: 'pay-1',
    channelId: `0x${'11'.repeat(32)}`,
    paymentHash: `0x${'22'.repeat(32)}`,
    direction: 'incoming',
    status: 'Open',
    complete: false,
    amount: 50n,
    version: 1,
    ...partial,
  };
}

afterEach(() => {
  cleanup();
});

describe('useHostedLspActivity', () => {
  it('reconciles snapshots and events with version ordering and computes derived state', async () => {
    const fake = fakeClient();
    fake.state.channels = [
      makeChannel({ operationId: 'ch-1', localBalance: 300n, remoteBalance: 700n, version: 2 }),
      makeChannel({
        operationId: 'ch-opening',
        channelId: null,
        state: 'Opening',
        ready: false,
        localBalance: 0n,
        remoteBalance: 0n,
        version: 1,
      }),
    ];
    fake.state.payments = [makePayment({ operationId: 'inv-1', direction: 'incoming', status: 'Open', complete: false })];

    const { result } = renderHook(
      ({ client, connected }) => useHostedLspActivity({ client, connected }),
      { initialProps: { client: fake.client as FiberLspClient | null, connected: true } },
    );

    await vi.waitFor(() => expect(result.current.loaded).toBe(true));

    expect(result.current.readyChannel?.operationId).toBe('ch-1');
    expect(result.current.openingChannel?.operationId).toBe('ch-opening');
    expect(result.current.balances).toEqual({ sendable: 300n, receivable: 700n });
    expect(result.current.hasPendingPayment).toBe(true);
    expect(result.current.awaitingInvoicePayment).toBe(true);
    expect(result.current.canTransact).toBe(false);
    // Unpaid incoming invoice still allows cooperative close.
    expect(result.current.canCloseChannel).toBe(true);

    // Stale event (version 1 < 2) must be ignored; newer balance event (version 3) applied.
    act(() => {
      fake.emit(
        FiberLspEvent.BalanceChanged,
        makeChannel({ operationId: 'ch-1', localBalance: 999n, remoteBalance: 1n, version: 1 }),
      );
    });
    expect(result.current.balances).toEqual({ sendable: 300n, receivable: 700n });

    act(() => {
      fake.emit(
        FiberLspEvent.BalanceChanged,
        makeChannel({ operationId: 'ch-1', localBalance: 350n, remoteBalance: 650n, version: 3 }),
      );
      fake.emit(
        FiberLspEvent.InvoiceChanged,
        makePayment({ operationId: 'inv-1', status: 'Paid', complete: true, version: 2 }),
      );
    });

    expect(result.current.balances).toEqual({ sendable: 350n, receivable: 650n });
    expect(result.current.hasPendingPayment).toBe(false);
    expect(result.current.canTransact).toBe(true);
    expect(result.current.canCloseChannel).toBe(true);

    // Outgoing pending payment blocks BOTH new transfers and cooperative close.
    act(() => {
      result.current.trackPayment(
        makePayment({ operationId: 'out-1', direction: 'outgoing', status: 'Inflight', complete: false }),
      );
    });
    expect(result.current.awaitingInvoicePayment).toBe(false);
    expect(result.current.canTransact).toBe(false);
    expect(result.current.canCloseChannel).toBe(false);

    // Closing / ShuttingDown channels populate closingChannel, NOT openingChannel.
    act(() => {
      result.current.trackChannel(
        makeChannel({
          operationId: 'ch-closing',
          state: 'ShuttingDown',
          ready: false,
          closed: false,
          version: 1,
        }),
      );
    });
    expect(result.current.closingChannel?.operationId).toBe('ch-closing');
    expect(result.current.openingChannel?.operationId).toBe('ch-opening');

    // Cross-tenant trackChannel / trackPayment calls are ignored.
    act(() => {
      result.current.trackChannel(makeChannel({ tenantId: 'other-tenant', operationId: 'ch-foreign' }));
      result.current.trackPayment(makePayment({ tenantId: 'other-tenant', operationId: 'pay-foreign' }));
    });
    expect(result.current.channels.some((c) => c.operationId === 'ch-foreign')).toBe(false);
    expect(result.current.payments.some((p) => p.operationId === 'pay-foreign')).toBe(false);
  });

  it('calls listChannels before listPayments so silent post-sync expirations are observed', async () => {
    const fake = fakeClient();
    const callOrder: string[] = [];
    fake.state.payments = [makePayment({ operationId: 'exp-1', status: 'Open', complete: false, version: 1 })];
    fake.listChannels.mockImplementation(async () => {
      callOrder.push('listChannels');
      // Simulate SDK sync silently expiring the unsent payment without emitting an event.
      fake.state.payments = [
        makePayment({ operationId: 'exp-1', status: 'Expired', complete: true, version: 2 }),
      ];
      return [makeChannel()];
    });
    fake.listPayments.mockImplementation(async () => {
      callOrder.push('listPayments');
      return fake.state.payments;
    });

    const { result } = renderHook(() =>
      useHostedLspActivity({ client: fake.client, connected: true }),
    );
    await vi.waitFor(() => expect(result.current.loaded).toBe(true));
    expect(callOrder).toEqual(['listChannels', 'listPayments']);
    expect(result.current.hasPendingPayment).toBe(false);
    expect(result.current.canTransact).toBe(true);
  });

  it('resets state on lock (null client) and ignores stale snapshots from previous client', async () => {
    let resolveSlowChannels!: (channels: ChannelInfo[]) => void;
    const slowClient = fakeClient();
    slowClient.listChannels.mockImplementation(
      () =>
        new Promise<ChannelInfo[]>((resolve) => {
          resolveSlowChannels = resolve;
        }),
    );

    const { result, rerender } = renderHook(
      ({ client, connected }) => useHostedLspActivity({ client, connected }),
      { initialProps: { client: slowClient.client as FiberLspClient | null, connected: true } },
    );

    expect(result.current.refreshing).toBe(true);

    // Lock wallet before slowClient finishes.
    rerender({ client: null, connected: false });
    expect(result.current.channels).toEqual([]);
    expect(result.current.loaded).toBe(false);
    expect(result.current.refreshing).toBe(false);

    // Late resolution from old client must not leak into locked state.
    await act(async () => {
      resolveSlowChannels([makeChannel()]);
      await Promise.resolve();
    });
    expect(result.current.channels).toEqual([]);
    expect(result.current.loaded).toBe(false);
  });

  it('surfaces snapshot errors and allows manual refresh recovery', async () => {
    const fake = fakeClient();
    fake.listChannels.mockRejectedValueOnce(new Error('rpc timeout'));

    const { result } = renderHook(() =>
      useHostedLspActivity({ client: fake.client, connected: true }),
    );

    await vi.waitFor(() => expect(result.current.error).toBe('rpc timeout'));
    expect(result.current.loaded).toBe(false);

    fake.state.channels = [makeChannel()];
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.loaded).toBe(true);
    expect(result.current.channels).toHaveLength(1);
  });

  it('accepts useHostedLsp-shaped { wallet, connection } directly', async () => {
    const fake = fakeClient();
    fake.state.channels = [makeChannel({ localBalance: 500n, remoteBalance: 250n })];

    const { result } = renderHook(() =>
      useHostedLspActivity({
        wallet: {
          client: fake.client,
          tenant: { tenantId: 't1' } as never,
          restored: false,
          close: async () => {},
          storage: {} as never,
        },
        connection: 'connected',
      }),
    );

    await vi.waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.balances).toEqual({ sendable: 500n, receivable: 250n });
    expect(result.current.canTransact).toBe(true);
  });
});
