import type { ChannelInfo, FiberLspClient, PaymentInfo } from 'fiber-lsp-sdk';
import { FiberLspError, FiberLspEvent } from 'fiber-lsp-sdk';

export interface WaitOptions {
  /** Give up after this many milliseconds. Default 300_000 (5 min). */
  timeoutMs?: number;
}

function timeoutError(what: string, timeoutMs: number): FiberLspError {
  return new FiberLspError('NOT_READY', `Timed out after ${timeoutMs}ms waiting for ${what}`);
}

/**
 * Core event+snapshot wait loop shared by the channel/payment waiters.
 * Seeds from the client's current records, then follows events, keeping the
 * record with the highest version per the SDK's reconciliation rule.
 */
async function waitFor<T extends { operationId: string; version: number }>(
  what: string,
  options: WaitOptions,
  seed: () => Promise<T | undefined>,
  subscribe: (listener: (value: T) => void) => () => void,
  done: (value: T) => 'pending' | 'done' | { failed: string },
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  return new Promise<T>((resolve, reject) => {
    let latest: T | undefined;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      fn();
    };
    const consider = (value: T) => {
      if (latest && value.operationId === latest.operationId && value.version < latest.version) {
        return; // stale event; keep the newer record
      }
      latest = value;
      const verdict = done(value);
      if (verdict === 'done') finish(() => resolve(value));
      else if (typeof verdict === 'object') {
        finish(() => reject(new FiberLspError('REJECTED', `${what} failed: ${verdict.failed}`)));
      }
    };
    const timer = setTimeout(() => finish(() => reject(timeoutError(what, timeoutMs))), timeoutMs);
    // Subscribe BEFORE the snapshot so no transition is missed in between.
    const unsubscribe = subscribe(consider);
    seed()
      .then((value) => {
        if (value) consider(value);
      })
      .catch((error) => finish(() => reject(error)));
  });
}

export interface WaitForChannelOptions extends WaitOptions {
  /** Match by operation id (from openChannel) or by channel id. */
  operationId?: string;
  channelId?: string;
  /** Custom completion predicate; defaults to ready-or-failed. */
  until?: (channel: ChannelInfo) => boolean;
}

/**
 * Wait until a channel reaches a condition — by default `ready === true`
 * (funding verified on chain and recovery signature checked by the SDK).
 * Rejects if the channel records a `failureReason`.
 */
export function waitForChannel(
  client: FiberLspClient,
  match: WaitForChannelOptions,
  options: WaitOptions = {},
): Promise<ChannelInfo> {
  const matches = (channel: ChannelInfo) =>
    (match.operationId !== undefined && channel.operationId === match.operationId) ||
    (match.channelId !== undefined && channel.channelId === match.channelId);
  const until = match.until ?? ((channel: ChannelInfo) => channel.ready);
  return waitFor<ChannelInfo>(
    `channel ${match.operationId ?? match.channelId}`,
    options,
    async () => (await client.listChannels()).find(matches),
    (listener) => client.on(FiberLspEvent.ChannelChanged, (c) => matches(c) && listener(c)),
    (channel) => {
      if (channel.failureReason) return { failed: channel.failureReason };
      return until(channel) ? 'done' : 'pending';
    },
  );
}

/** Wait until a channel is ready for payments. */
export function waitForChannelReady(
  client: FiberLspClient,
  match: { operationId?: string; channelId?: string },
  options: WaitOptions = {},
): Promise<ChannelInfo> {
  return waitForChannel(client, match, options);
}

export interface WaitForPaymentOptions extends WaitOptions {
  paymentHash?: string;
  operationId?: string;
}

/**
 * Wait until a payment or invoice reaches a terminal state. Resolves with the
 * record when `complete === true`; rejects on a failed status.
 */
export function waitForPayment(
  client: FiberLspClient,
  match: WaitForPaymentOptions,
  options: WaitOptions = {},
): Promise<PaymentInfo> {
  const matches = (payment: PaymentInfo) =>
    (match.paymentHash != null && payment.paymentHash === match.paymentHash) ||
    (match.operationId !== undefined && payment.operationId === match.operationId);
  return waitFor<PaymentInfo>(
    `payment ${match.paymentHash ?? match.operationId}`,
    options,
    async () => (await client.listPayments()).find(matches),
    (listener) => {
      const offPayment = client.on(FiberLspEvent.PaymentChanged, (p) => matches(p) && listener(p));
      const offInvoice = client.on(FiberLspEvent.InvoiceChanged, (p) => matches(p) && listener(p));
      return () => {
        offPayment();
        offInvoice();
      };
    },
    (payment) => {
      if (payment.status === 'Failed') {
        return { failed: payment.failureReason ?? 'payment failed' };
      }
      return payment.complete ? 'done' : 'pending';
    },
  );
}
