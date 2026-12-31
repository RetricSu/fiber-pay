import { FiberLspEvent } from 'fiber-lsp-sdk';
import type { ChannelInfo, FiberLspClient, FundingWallet, PaymentInfo } from 'fiber-lsp-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  closeChannelAndWait,
  createInvoiceAndWait,
  openChannelAndWait,
  payInvoiceAndWait,
  waitForChannel,
  waitForChannelClosed,
  waitForChannelReady,
  waitForPayment,
} from '../src/waiters.js';

type Listener = (value: never) => void;

/** Minimal FiberLspClient stand-in: snapshot lists + event emitter. */
function fakeClient() {
  const listeners = new Map<string, Set<Listener>>();
  const state = { channels: [] as ChannelInfo[], payments: [] as PaymentInfo[] };
  const client = {
    listChannels: () => Promise.resolve(state.channels),
    listPayments: () => Promise.resolve(state.payments),
    on(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => set.delete(listener);
    },
  } as unknown as FiberLspClient;
  const emit = (event: FiberLspEvent, value: unknown) => {
    for (const listener of listeners.get(event) ?? []) (listener as (v: unknown) => void)(value);
  };
  return { client, state, emit };
}

function channel(partial: Partial<ChannelInfo>): ChannelInfo {
  return {
    tenantId: 't',
    operationId: 'op-1',
    channelId: null,
    state: 'Opening',
    ready: false,
    closed: false,
    localBalance: 0n,
    remoteBalance: 0n,
    version: 1,
    ...partial,
  };
}

function payment(partial: Partial<PaymentInfo>): PaymentInfo {
  return {
    tenantId: 't',
    operationId: 'pay-1',
    channelId: `0x${'22'.repeat(32)}` as const,
    paymentHash: `0x${'33'.repeat(32)}` as const,
    direction: 'outgoing',
    status: 'Sent',
    complete: false,
    amount: 100n,
    version: 1,
    ...partial,
  };
}

describe('waitForChannelReady', () => {
  it('resolves immediately when the snapshot is already ready', async () => {
    const { client, state } = fakeClient();
    state.channels = [channel({ ready: true, channelId: `0x${'44'.repeat(32)}` })];
    const result = await waitForChannelReady(client, { operationId: 'op-1' });
    expect(result.ready).toBe(true);
  });

  it('follows events to readiness', async () => {
    const { client, emit } = fakeClient();
    const waiting = waitForChannelReady(client, { operationId: 'op-1' });
    emit(FiberLspEvent.ChannelChanged, channel({ version: 2 }));
    emit(FiberLspEvent.ChannelChanged, channel({ version: 3, ready: true }));
    await expect(waiting).resolves.toMatchObject({ ready: true, version: 3 });
  });

  it('rejects on failureReason', async () => {
    const { client, emit } = fakeClient();
    const waiting = waitForChannelReady(client, { operationId: 'op-1' });
    emit(FiberLspEvent.ChannelChanged, channel({ version: 2, failureReason: 'funding rejected' }));
    await expect(waiting).rejects.toMatchObject({
      code: 'REJECTED',
      message: expect.stringContaining('funding rejected'),
    });
  });

  it('times out', async () => {
    const { client } = fakeClient();
    await expect(
      waitForChannelReady(client, { operationId: 'op-1' }, { timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: 'NOT_READY' });
  });

  it('ignores stale event versions', async () => {
    const { client, emit } = fakeClient();
    const waiting = waitForChannelReady(client, { operationId: 'op-1' });
    emit(FiberLspEvent.ChannelChanged, channel({ version: 5, ready: true }));
    emit(FiberLspEvent.ChannelChanged, channel({ version: 2 })); // stale, must not regress
    await expect(waiting).resolves.toMatchObject({ version: 5 });
  });
});

describe('waitForPayment', () => {
  it('resolves when the payment completes via InvoiceChanged too', async () => {
    const { client, emit } = fakeClient();
    const waiting = waitForPayment(client, { paymentHash: `0x${'33'.repeat(32)}` });
    emit(FiberLspEvent.InvoiceChanged, payment({ direction: 'incoming', status: 'Paid', complete: true }));
    await expect(waiting).resolves.toMatchObject({ complete: true });
  });

  it('rejects on Failed status with the reason', async () => {
    const { client, emit } = fakeClient();
    const waiting = waitForPayment(client, { operationId: 'pay-1' });
    emit(
      FiberLspEvent.PaymentChanged,
      payment({ status: 'Failed', failureReason: 'no route', version: 2 }),
    );
    await expect(waiting).rejects.toMatchObject({ code: 'REJECTED' });
  });

  it('rejects inbound Expired and Cancelled instead of treating them as settled', async () => {
    for (const status of ['Expired', 'Cancelled']) {
      const { client, emit } = fakeClient();
      const waiting = waitForPayment(client, { operationId: 'pay-1' });
      emit(
        FiberLspEvent.InvoiceChanged,
        payment({ direction: 'incoming', status, complete: true, version: 2 }),
      );
      await expect(waiting, status).rejects.toMatchObject({ code: 'REJECTED' });
    }
  });

  it('rejects every failure terminal regardless of direction', async () => {
    // incoming can end Failed locally; outgoing can outlive its invoice.
    const cases = [
      { direction: 'incoming', status: 'Failed' },
      { direction: 'outgoing', status: 'Expired' },
      { direction: 'outgoing', status: 'Cancelled' },
    ] as const;
    for (const { direction, status } of cases) {
      const { client, emit } = fakeClient();
      const waiting = waitForPayment(client, { operationId: 'pay-1' }, { timeoutMs: 500 });
      emit(
        FiberLspEvent.PaymentChanged,
        payment({ direction, status, complete: true, version: 2 }),
      );
      await expect(waiting, `${direction}/${status}`).rejects.toMatchObject({ code: 'REJECTED' });
    }
  });

  it('does not resolve a successful status before local reconciliation completes', async () => {
    const { client, emit } = fakeClient();
    const waiting = waitForPayment(client, { operationId: 'pay-1' }, { timeoutMs: 200 });
    emit(FiberLspEvent.PaymentChanged, payment({ status: 'Success', complete: false }));
    emit(FiberLspEvent.PaymentChanged, payment({ status: 'Success', complete: true, version: 2 }));
    await expect(waiting).resolves.toMatchObject({ complete: true });
  });

  it('rejects cleanly when subscribe throws synchronously, without a dangling timer', async () => {
    const { client } = fakeClient();
    (client as { on: unknown }).on = () => {
      throw new Error('listener registration failed');
    };
    await expect(
      waitForPayment(client, { operationId: 'pay-1' }, { timeoutMs: 30 }),
    ).rejects.toThrow('listener registration failed');
    // Outlive the would-be timeout: a TDZ crash here would be an uncaught
    // exception that fails the whole test run.
    await new Promise((resolve) => setTimeout(resolve, 80));
  });

  it('honors timeoutMs and signal passed on the match options object', async () => {
    const { client } = fakeClient();
    await expect(waitForPayment(client, { operationId: 'pay-1', timeoutMs: 25 })).rejects.toMatchObject(
      { code: 'NOT_READY' },
    );

    const controller = new AbortController();
    const waiting = waitForPayment(client, { operationId: 'pay-1', signal: controller.signal });
    controller.abort('user cancelled');
    await expect(waiting).rejects.toMatchObject({ code: 'REJECTED' });
  });

  it('fails fast when neither paymentHash nor operationId is provided', async () => {
    const { client } = fakeClient();
    await expect(waitForPayment(client, {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('waitForChannel / waitForChannelClosed / lifecycle helpers', () => {
  it('honors timeoutMs passed on the match object and fails fast on empty matcher', async () => {
    const { client } = fakeClient();
    await expect(waitForChannel(client, {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(waitForChannel(client, { operationId: 'op-1', timeoutMs: 25 })).rejects.toMatchObject(
      { code: 'NOT_READY' },
    );
  });

  it('rejects immediately when signal is already aborted', async () => {
    const { client } = fakeClient();
    const controller = new AbortController();
    controller.abort();
    await expect(
      waitForChannelReady(client, { operationId: 'op-1' }, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'REJECTED' });
  });

  it('waitForChannelClosed resolves when channel.closed becomes true', async () => {
    const { client, emit } = fakeClient();
    const channelId = `0x${'44'.repeat(32)}` as const;
    const waiting = waitForChannelClosed(client, { channelId });
    emit(FiberLspEvent.ChannelChanged, channel({ channelId, state: 'ShuttingDown', version: 2 }));
    emit(
      FiberLspEvent.ChannelChanged,
      channel({ channelId, state: 'Closed', closed: true, version: 3 }),
    );
    await expect(waiting).resolves.toMatchObject({ closed: true, version: 3 });
  });

  it('openChannelAndWait steps through needsWallet and waits for ready', async () => {
    const { client, emit } = fakeClient();
    const openChannel = vi
      .fn()
      .mockResolvedValueOnce(channel({ operationId: 'op-open', needsWallet: true, version: 1 }))
      .mockResolvedValueOnce(channel({ operationId: 'op-open', needsWallet: false, version: 2 }));
    (client as unknown as { openChannel: typeof openChannel }).openChannel = openChannel;

    const wallet = {} as FundingWallet;
    const promise = openChannelAndWait(client, { wallet, newChannel: true, timeoutMs: 500 });
    await vi.waitFor(() => expect(openChannel).toHaveBeenCalledTimes(2));
    expect(openChannel).toHaveBeenNthCalledWith(1, { wallet, newChannel: true });
    expect(openChannel).toHaveBeenNthCalledWith(2, { wallet });

    emit(
      FiberLspEvent.ChannelChanged,
      channel({ operationId: 'op-open', ready: true, version: 3 }),
    );
    await expect(promise).resolves.toMatchObject({ operationId: 'op-open', ready: true });
  });

  it('openChannelAndWait guards against infinite needsWallet loops', async () => {
    const { client } = fakeClient();
    const openChannel = vi
      .fn()
      .mockResolvedValue(channel({ operationId: 'op-stuck', needsWallet: true }));
    (client as unknown as { openChannel: typeof openChannel }).openChannel = openChannel;
    await expect(
      openChannelAndWait(client, { wallet: {} as FundingWallet, maxWalletSteps: 3 }),
    ).rejects.toMatchObject({ code: 'NOT_READY' });
    expect(openChannel).toHaveBeenCalledTimes(3);
  });

  it('closeChannelAndWait initiates close and waits until closed', async () => {
    const { client, emit } = fakeClient();
    const channelId = `0x${'55'.repeat(32)}` as const;
    const closeChannel = vi
      .fn()
      .mockResolvedValue(channel({ operationId: 'op-close', channelId, state: 'ShuttingDown' }));
    (client as unknown as { closeChannel: typeof closeChannel }).closeChannel = closeChannel;

    const promise = closeChannelAndWait(client, channelId, { timeoutMs: 500 });
    await vi.waitFor(() => expect(closeChannel).toHaveBeenCalledWith(channelId));
    emit(
      FiberLspEvent.ChannelChanged,
      channel({ operationId: 'op-close', channelId, state: 'Closed', closed: true, version: 2 }),
    );
    await expect(promise).resolves.toMatchObject({ channelId, closed: true });
  });

  it('createInvoiceAndWait invokes onInvoice and waits for Paid + complete', async () => {
    const { client, emit } = fakeClient();
    const channelId = `0x${'66'.repeat(32)}` as const;
    const paymentHash = `0x${'77'.repeat(32)}` as const;
    const created = {
      ...payment({
        operationId: 'inv-1',
        channelId,
        paymentHash,
        direction: 'incoming',
        status: 'Open',
        complete: false,
      }),
      paymentHash,
      invoice: 'fibt1invoice',
    };
    (client as unknown as { createInvoice: unknown }).createInvoice = vi
      .fn()
      .mockResolvedValue(created);

    const seenInvoices: string[] = [];
    const promise = createInvoiceAndWait(client, {
      channelId,
      amount: 500n,
      timeoutMs: 500,
      onInvoice: (inv) => {
        seenInvoices.push(inv.invoice);
      },
    });
    await vi.waitFor(() => expect(seenInvoices).toEqual(['fibt1invoice']));
    emit(
      FiberLspEvent.InvoiceChanged,
      payment({
        operationId: 'inv-1',
        channelId,
        paymentHash,
        direction: 'incoming',
        status: 'Paid',
        complete: true,
        version: 2,
      }),
    );
    await expect(promise).resolves.toMatchObject({ paymentHash, status: 'Paid', complete: true });
  });

  it('payInvoiceAndWait sends payment and waits by operationId until Success + complete', async () => {
    const { client, emit } = fakeClient();
    const channelId = `0x${'88'.repeat(32)}` as const;
    (client as unknown as { payInvoice: unknown }).payInvoice = vi.fn().mockResolvedValue(
      payment({
        operationId: 'out-1',
        channelId,
        paymentHash: null,
        direction: 'outgoing',
        status: 'Inflight',
        complete: false,
      }),
    );

    const promise = payInvoiceAndWait(client, {
      channelId,
      invoice: 'fibt1invoice',
      maxFee: 100n,
      timeoutMs: 500,
    });
    await vi.waitFor(() =>
      expect((client as unknown as { payInvoice: ReturnType<typeof vi.fn> }).payInvoice).toHaveBeenCalledTimes(1),
    );
    emit(
      FiberLspEvent.PaymentChanged,
      payment({
        operationId: 'out-1',
        channelId,
        direction: 'outgoing',
        status: 'Success',
        complete: true,
        version: 2,
      }),
    );
    await expect(promise).resolves.toMatchObject({
      operationId: 'out-1',
      status: 'Success',
      complete: true,
    });
  });

  it('validates timeoutMs before sending RPCs and skips onInvoice on already-failed invoice', async () => {
    const { client } = fakeClient();
    const channelId = `0x${'99'.repeat(32)}` as const;
    const payInvoice = vi.fn();
    const createInvoice = vi.fn().mockResolvedValue({
      ...payment({
        operationId: 'inv-fail',
        channelId,
        direction: 'incoming',
        status: 'Failed',
        failureReason: 'channel closed',
      }),
      paymentHash: `0x${'aa'.repeat(32)}` as const,
      invoice: 'fibt1dead',
    });
    (client as unknown as { payInvoice: unknown; createInvoice: unknown }).payInvoice = payInvoice;
    (client as unknown as { createInvoice: unknown }).createInvoice = createInvoice;

    await expect(
      payInvoiceAndWait(client, { channelId, invoice: 'fibt1x', maxFee: 10n, timeoutMs: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(payInvoice).not.toHaveBeenCalled();

    const onInvoice = vi.fn();
    await expect(
      createInvoiceAndWait(client, { channelId, amount: 100n, onInvoice }),
    ).rejects.toMatchObject({ code: 'REJECTED' });
    expect(onInvoice).not.toHaveBeenCalled();
  });
});
