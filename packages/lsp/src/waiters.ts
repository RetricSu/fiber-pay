import type {
  ChannelInfo,
  CreateInvoiceOptions,
  FiberLspClient,
  Hex,
  OpenChannelOptions,
  PayInvoiceOptions,
  PaymentInfo,
} from 'fiber-lsp-sdk';
import { FiberLspError, FiberLspEvent } from 'fiber-lsp-sdk';

export interface WaitOptions {
  /** Give up after this many milliseconds. Default 300_000 (5 min). */
  timeoutMs?: number;
  /** Optional abort signal to cancel waiting without leaking timers or listeners. */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_WALLET_STEPS = 8;

function timeoutError(what: string, timeoutMs: number): FiberLspError {
  return new FiberLspError('NOT_READY', `Timed out after ${timeoutMs}ms waiting for ${what}`);
}

function abortError(what: string, signal: AbortSignal): FiberLspError {
  return new FiberLspError('REJECTED', `Aborted waiting for ${what}`, {
    cause: signal.reason,
  });
}

function resolveWaitOptions(primary: WaitOptions, secondary: WaitOptions): WaitOptions {
  return {
    timeoutMs: secondary.timeoutMs ?? primary.timeoutMs,
    signal: secondary.signal ?? primary.signal,
  };
}

function assertValidTimeoutMs(timeoutMs: number | undefined): void {
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new FiberLspError('INVALID_ARGUMENT', 'timeoutMs must be a positive finite number');
  }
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new FiberLspError('INVALID_ARGUMENT', 'timeoutMs must be a positive finite number');
  }
  const { signal } = options;
  if (signal?.aborted) {
    throw abortError(what, signal);
  }

  return new Promise<T>((resolve, reject) => {
    let latest: T | undefined;
    let settled = false;
    // Declared with defaults up front: finish() may run from any callback,
    // including a synchronous subscribe() failure, and must never touch a
    // binding in the temporal dead zone.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: () => void = () => {};
    let onAbort: (() => void) | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      try {
        unsubscribe();
      } catch {
        // Listener teardown must not mask the settled result.
      }
      fn();
    };

    const consider = (value: T) => {
      if (settled) return;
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

    if (signal) {
      onAbort = () => finish(() => reject(abortError(what, signal)));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => finish(() => reject(timeoutError(what, timeoutMs))), timeoutMs);

    // Subscribe BEFORE the snapshot so no transition is missed in between.
    try {
      unsubscribe = subscribe(consider);
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      return;
    }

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
  if (match.operationId === undefined && match.channelId === undefined) {
    return Promise.reject(
      new FiberLspError('INVALID_ARGUMENT', 'waitForChannel requires operationId or channelId'),
    );
  }
  const merged = resolveWaitOptions(match, options);
  const matches = (channel: ChannelInfo) =>
    (match.operationId !== undefined && channel.operationId === match.operationId) ||
    (match.channelId !== undefined && channel.channelId === match.channelId);
  const until = match.until ?? ((channel: ChannelInfo) => channel.ready);
  return waitFor<ChannelInfo>(
    `channel ${match.operationId ?? match.channelId}`,
    merged,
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
  match: Omit<WaitForChannelOptions, 'until'>,
  options: WaitOptions = {},
): Promise<ChannelInfo> {
  return waitForChannel(client, match, options);
}

/** Wait until a channel is closed and both refunds have been verified on chain. */
export function waitForChannelClosed(
  client: FiberLspClient,
  match: Omit<WaitForChannelOptions, 'until'>,
  options: WaitOptions = {},
): Promise<ChannelInfo> {
  return waitForChannel(client, { ...match, until: (channel) => channel.closed }, options);
}

export interface OpenChannelAndWaitOptions extends OpenChannelOptions, WaitOptions {
  /**
   * Maximum total `openChannel` calls (initial call plus `needsWallet` retries).
   * Default 8.
   */
  maxWalletSteps?: number;
}

/**
 * Open a channel (or resume an in-flight opening), drive any `needsWallet`
 * funding steps with a loop guard, and wait until the channel is ready.
 * Note: `timeoutMs` bounds the `waitForChannelReady` phase, not individual
 * `openChannel` wallet steps.
 */
export async function openChannelAndWait(
  client: FiberLspClient,
  options: OpenChannelAndWaitOptions,
): Promise<ChannelInfo> {
  assertValidTimeoutMs(options.timeoutMs);
  const maxWalletSteps = options.maxWalletSteps ?? DEFAULT_MAX_WALLET_STEPS;
  if (!Number.isSafeInteger(maxWalletSteps) || maxWalletSteps < 1) {
    throw new FiberLspError('INVALID_ARGUMENT', 'maxWalletSteps must be a positive integer');
  }
  if (options.signal?.aborted) {
    throw abortError('channel open', options.signal);
  }

  let channel = await client.openChannel({
    wallet: options.wallet,
    ...(options.newChannel !== undefined ? { newChannel: options.newChannel } : {}),
  });
  let steps = 0;
  while (channel.needsWallet) {
    if (options.signal?.aborted) {
      throw abortError(`channel ${channel.operationId}`, options.signal);
    }
    steps += 1;
    if (steps >= maxWalletSteps) {
      throw new FiberLspError(
        'NOT_READY',
        `Channel opening ${channel.operationId} still requires wallet after ${maxWalletSteps} steps`,
      );
    }
    channel = await client.openChannel({ wallet: options.wallet });
  }
  if (channel.failureReason) {
    throw new FiberLspError(
      'REJECTED',
      `channel ${channel.operationId} failed: ${channel.failureReason}`,
    );
  }
  if (channel.ready) {
    return channel;
  }
  return waitForChannelReady(
    client,
    { operationId: channel.operationId },
    { timeoutMs: options.timeoutMs, signal: options.signal },
  );
}

/**
 * Request a cooperative channel close and wait until both refunds are verified
 * on chain (`closed === true`).
 */
export async function closeChannelAndWait(
  client: FiberLspClient,
  channelId: Hex,
  options: WaitOptions = {},
): Promise<ChannelInfo> {
  assertValidTimeoutMs(options.timeoutMs);
  if (options.signal?.aborted) {
    throw abortError(`channel ${channelId}`, options.signal);
  }
  const closing = await client.closeChannel(channelId);
  if (closing.failureReason) {
    throw new FiberLspError('REJECTED', `channel ${channelId} failed: ${closing.failureReason}`);
  }
  if (closing.closed) {
    return closing;
  }
  return waitForChannelClosed(client, { channelId, operationId: closing.operationId }, options);
}

export interface WaitForPaymentOptions extends WaitOptions {
  paymentHash?: string;
  operationId?: string;
}

export interface CreateInvoiceAndWaitOptions extends CreateInvoiceOptions, WaitOptions {
  /**
   * Invoked as soon as the invoice is created (before waiting for settlement)
   * so the caller can display or send the encoded invoice string to the payer.
   */
  onInvoice?: (
    created: PaymentInfo & { paymentHash: Hex; invoice: string },
  ) => void | Promise<void>;
}

export interface PayInvoiceAndWaitOptions extends PayInvoiceOptions, WaitOptions {}

/**
 * Create an incoming invoice on a ready channel, optionally surface the invoice
 * via `onInvoice`, and wait until it settles (`Paid` + `complete`) or reaches a
 * terminal failure (`Expired`, `Cancelled`, `Failed`).
 */
export async function createInvoiceAndWait(
  client: FiberLspClient,
  options: CreateInvoiceAndWaitOptions,
): Promise<PaymentInfo> {
  assertValidTimeoutMs(options.timeoutMs);
  if (options.signal?.aborted) {
    throw abortError('invoice creation', options.signal);
  }
  const { timeoutMs, signal, onInvoice, ...invoiceOptions } = options;
  const created = await client.createInvoice(invoiceOptions);
  if (signal?.aborted) {
    throw abortError(`payment ${created.paymentHash}`, signal);
  }
  if (['Failed', 'Expired', 'Cancelled'].includes(created.status)) {
    throw new FiberLspError(
      'REJECTED',
      `payment ${created.paymentHash} failed: ${created.failureReason ?? created.status}`,
    );
  }
  if (onInvoice) {
    await onInvoice(created);
  }
  if (signal?.aborted) {
    throw abortError(`payment ${created.paymentHash}`, signal);
  }
  if (created.complete && created.status === 'Paid') {
    return created;
  }
  return waitForPayment(client, { paymentHash: created.paymentHash }, { timeoutMs, signal });
}

/**
 * Pay an invoice from a ready channel and wait until local reconciliation
 * completes (`Success` + `complete`) or fails (`Failed`, `Expired`, `Cancelled`).
 */
export async function payInvoiceAndWait(
  client: FiberLspClient,
  options: PayInvoiceAndWaitOptions,
): Promise<PaymentInfo> {
  assertValidTimeoutMs(options.timeoutMs);
  if (options.signal?.aborted) {
    throw abortError('payment send', options.signal);
  }
  const { timeoutMs, signal, ...payOptions } = options;
  const sent = await client.payInvoice(payOptions);
  if (sent.complete && sent.status === 'Success') {
    return sent;
  }
  if (['Failed', 'Expired', 'Cancelled'].includes(sent.status)) {
    throw new FiberLspError(
      'REJECTED',
      `payment ${sent.operationId} failed: ${sent.failureReason ?? sent.status}`,
    );
  }
  return waitForPayment(client, { operationId: sent.operationId }, { timeoutMs, signal });
}

/**
 * Wait until a payment or invoice reaches a terminal state.
 *
 * Terminal semantics mirror the SDK's reconciliation: a payment resolves
 * only on its success status (`Paid` incoming, `Success` outgoing) with
 * `complete === true` (local reconciliation finished). `Failed`, `Expired`,
 * and `Cancelled` are terminal failures on either direction — an incoming
 * invoice can end Failed locally, and an outgoing payment can outlive its
 * invoice. Anything else keeps waiting until the timeout.
 */
export function waitForPayment(
  client: FiberLspClient,
  match: WaitForPaymentOptions,
  options: WaitOptions = {},
): Promise<PaymentInfo> {
  if (match.paymentHash == null && match.operationId === undefined) {
    return Promise.reject(
      new FiberLspError('INVALID_ARGUMENT', 'waitForPayment requires paymentHash or operationId'),
    );
  }
  const merged = resolveWaitOptions(match, options);
  const matches = (payment: PaymentInfo) =>
    (match.paymentHash != null && payment.paymentHash === match.paymentHash) ||
    (match.operationId !== undefined && payment.operationId === match.operationId);
  return waitFor<PaymentInfo>(
    `payment ${match.paymentHash ?? match.operationId}`,
    merged,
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
      const incoming = payment.direction === 'incoming';
      const succeeded = incoming ? payment.status === 'Paid' : payment.status === 'Success';
      // Failure statuses observed on either side of the flow: an incoming
      // invoice can end Failed locally, an outgoing payment can outlive its
      // invoice (Expired) or be Cancelled. Any of these is terminal.
      const failed = ['Failed', 'Expired', 'Cancelled'].includes(payment.status);
      if (failed) {
        return { failed: payment.failureReason ?? payment.status };
      }
      return succeeded && payment.complete ? 'done' : 'pending';
    },
  );
}
