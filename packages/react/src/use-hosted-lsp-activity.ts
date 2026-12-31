import {
  type ChannelInfo,
  type FiberLspClient,
  FiberLspEvent,
  type PaymentInfo,
} from '@fiber-pay/lsp';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UseHostedLspResult } from './use-hosted-lsp.js';

export type UseHostedLspActivityOptions =
  | {
      /** Active tenant client, or null/undefined while locked. */
      client: FiberLspClient | null | undefined;
      /** Whether the client connection is currently `'connected'`. */
      connected: boolean;
    }
  | Pick<UseHostedLspResult, 'wallet' | 'connection'>;

export interface HostedLspBalances {
  /**
   * Aggregate local (sendable) balance across ready, non-closed channels.
   * Assumes a single asset per tenant (plain CKB); do not mix UDT and CKB units.
   */
  sendable: bigint;
  /**
   * Aggregate remote (receivable) balance across ready, non-closed channels.
   * Assumes a single asset per tenant (plain CKB); do not mix UDT and CKB units.
   */
  receivable: bigint;
}

export interface HostedLspActivity {
  channels: ChannelInfo[];
  payments: PaymentInfo[];
  /** True after the initial snapshot reconciliation has succeeded for the active client. */
  loaded: boolean;
  /** True while a manual or reconnect snapshot refresh is in flight. */
  refreshing: boolean;
  /** Last snapshot reconciliation error, if any. */
  error: string | null;
  /** First ready, non-closed channel. */
  readyChannel: ChannelInfo | undefined;
  /** First in-flight channel opening (not ready, not closed, not closing, no failureReason). */
  openingChannel: ChannelInfo | undefined;
  /** First channel currently shutting down or awaiting on-chain close verification. */
  closingChannel: ChannelInfo | undefined;
  /** Aggregate balances across ready, non-closed channels. */
  balances: HostedLspBalances;
  /** All payments and invoices whose local reconciliation is not yet complete. */
  pendingPayments: PaymentInfo[];
  hasPendingPayment: boolean;
  /**
   * True when every pending record is an open incoming invoice awaiting payment.
   * Under single-transfer-slot SDK rules this blocks starting new transfers,
   * while still permitting cooperative channel close.
   */
  awaitingInvoicePayment: boolean;
  /** True when connected, loaded, a ready channel exists, and no transfer is pending. */
  canTransact: boolean;
  /**
   * True when connected, loaded, a ready channel with a `channelId` exists, and
   * either no transfer is pending or only open incoming invoice(s) are pending.
   */
  canCloseChannel: boolean;
  /** Reconcile channels and payments from the client snapshot on demand. */
  refresh: () => Promise<void>;
  /** Optimistically merge a channel record using the SDK's version-reconciliation rule. */
  trackChannel: (channel: ChannelInfo) => void;
  /** Optimistically merge a payment record using the SDK's version-reconciliation rule. */
  trackPayment: (payment: PaymentInfo) => void;
}

function reconcile<T extends { operationId: string; version: number }>(
  current: T[],
  updates: readonly T[],
): T[] {
  const records = new Map(current.map((item) => [item.operationId, item]));
  for (const item of updates) {
    const previous = records.get(item.operationId);
    if (!previous || item.version >= previous.version) {
      records.set(item.operationId, item);
    }
  }
  return [...records.values()];
}

const CLOSING_CHANNEL_STATES = new Set(['ShuttingDown', 'Closed', 'closing']);

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Subscribe to Hosted LSP channel/payment events, reconcile snapshots on
 * connection and demand using version ordering, and expose derived wallet
 * readiness flags (`readyChannel`, `openingChannel`, `balances`,
 * `canTransact`, `canCloseChannel`).
 */
export function useHostedLspActivity(options: UseHostedLspActivityOptions): HostedLspActivity {
  const client = 'client' in options ? options.client : options.wallet?.client;
  const connected = 'connected' in options ? options.connected : options.connection === 'connected';
  const clientRef = useRef<FiberLspClient | null | undefined>(client);
  clientRef.current = client;

  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);

  const [channels, setChannels] = useState<ChannelInfo[]>([]);
  const [payments, setPayments] = useState<PaymentInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset state and wire event listeners whenever the client instance changes.
  useEffect(() => {
    refreshSeqRef.current += 1;
    setChannels([]);
    setPayments([]);
    setLoaded(false);
    setRefreshing(false);
    setError(null);

    if (!client) return;

    const onChannel = (item: ChannelInfo) => setChannels((current) => reconcile(current, [item]));
    const onPayment = (item: PaymentInfo) => setPayments((current) => reconcile(current, [item]));
    const unlisten = [
      client.on(FiberLspEvent.ChannelChanged, onChannel),
      client.on(FiberLspEvent.BalanceChanged, onChannel),
      client.on(FiberLspEvent.PaymentChanged, onPayment),
      client.on(FiberLspEvent.InvoiceChanged, onPayment),
    ];
    return () => {
      for (const stop of unlisten) stop();
    };
  }, [client]);

  const refresh = useCallback(async () => {
    const target = clientRef.current;
    if (!target) return;
    const seq = ++refreshSeqRef.current;
    setRefreshing(true);
    setError(null);
    try {
      // `listChannels()` triggers SDK sync (which may silently expire stale
      // unsent payments in storage without emitting an event). Run it before
      // reading `listPayments()` so the payment snapshot reflects post-sync state.
      const channelUpdates = await target.listChannels();
      if (!mountedRef.current || clientRef.current !== target || refreshSeqRef.current !== seq) {
        return;
      }
      const paymentUpdates = await target.listPayments();
      if (!mountedRef.current || clientRef.current !== target || refreshSeqRef.current !== seq) {
        return;
      }
      setChannels((current) => reconcile(current, channelUpdates));
      setPayments((current) => reconcile(current, paymentUpdates));
      setLoaded(true);
    } catch (failure) {
      if (!mountedRef.current || clientRef.current !== target || refreshSeqRef.current !== seq) {
        return;
      }
      setError(errorMessage(failure));
    } finally {
      if (mountedRef.current && clientRef.current === target && refreshSeqRef.current === seq) {
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!client || !connected) return;
    void refresh();
  }, [client, connected, refresh]);

  const trackChannel = useCallback((channel: ChannelInfo) => {
    const target = clientRef.current;
    if (!target || channel.tenantId !== target.tenantId) return;
    setChannels((current) => reconcile(current, [channel]));
  }, []);

  const trackPayment = useCallback((payment: PaymentInfo) => {
    const target = clientRef.current;
    if (!target || payment.tenantId !== target.tenantId) return;
    setPayments((current) => reconcile(current, [payment]));
  }, []);

  return useMemo(() => {
    const readyChannels = channels.filter((channel) => channel.ready && !channel.closed);
    const readyChannel = readyChannels[0];
    const closingChannel = channels.find(
      (channel) => !channel.closed && CLOSING_CHANNEL_STATES.has(channel.state),
    );
    const openingChannel = channels.find(
      (channel) =>
        !channel.ready &&
        !channel.closed &&
        !channel.failureReason &&
        !CLOSING_CHANNEL_STATES.has(channel.state),
    );
    let sendable = 0n;
    let receivable = 0n;
    for (const channel of readyChannels) {
      sendable += channel.localBalance;
      receivable += channel.remoteBalance;
    }
    const pendingPayments = payments.filter((payment) => !payment.complete);
    const hasPendingPayment = pendingPayments.length > 0;
    const awaitingInvoicePayment =
      hasPendingPayment &&
      pendingPayments.every(
        (payment) => payment.direction === 'incoming' && payment.status === 'Open',
      );
    const canTransact =
      connected && loaded && Boolean(readyChannel?.channelId) && !hasPendingPayment;
    const canCloseChannel =
      connected &&
      loaded &&
      Boolean(readyChannel?.channelId) &&
      (!hasPendingPayment || awaitingInvoicePayment);

    return {
      channels,
      payments,
      loaded,
      refreshing,
      error,
      readyChannel,
      openingChannel,
      closingChannel,
      balances: { sendable, receivable },
      pendingPayments,
      hasPendingPayment,
      awaitingInvoicePayment,
      canTransact,
      canCloseChannel,
      refresh,
      trackChannel,
      trackPayment,
    };
  }, [
    channels,
    payments,
    loaded,
    refreshing,
    error,
    connected,
    refresh,
    trackChannel,
    trackPayment,
  ]);
}
