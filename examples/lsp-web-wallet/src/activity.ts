import {
  type ChannelInfo,
  type FiberLspClient,
  FiberLspEvent,
  type PaymentInfo,
} from '@fiber-pay/lsp';
import { useEffect, useState } from 'react';

function reconcile<T extends { operationId: string; version: number }>(current: T[], updates: T[]) {
  const records = new Map(current.map((item) => [item.operationId, item]));
  for (const item of updates) {
    const previous = records.get(item.operationId);
    if (!previous || item.version >= previous.version) records.set(item.operationId, item);
  }
  return [...records.values()];
}

export function useActivity(client: FiberLspClient, connected: boolean) {
  const [channels, setChannels] = useState<ChannelInfo[]>([]);
  const [payments, setPayments] = useState<PaymentInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [listError, setListError] = useState<string>();

  useEffect(() => {
    const channel = (item: ChannelInfo) => setChannels((current) => reconcile(current, [item]));
    const payment = (item: PaymentInfo) => setPayments((current) => reconcile(current, [item]));
    const unlisten = [
      client.on(FiberLspEvent.ChannelChanged, channel),
      client.on(FiberLspEvent.BalanceChanged, channel),
      client.on(FiberLspEvent.PaymentChanged, payment),
      client.on(FiberLspEvent.InvoiceChanged, payment),
    ];
    return () => {
      for (const stop of unlisten) stop();
    };
  }, [client]);

  useEffect(() => {
    if (!connected) return;
    let active = true;
    setListError(undefined);
    void Promise.all([client.listPayments(), client.listChannels()])
      .then(([paymentUpdates, channelUpdates]) => {
        if (active) {
          setPayments((current) => reconcile(current, paymentUpdates));
          setChannels((current) => reconcile(current, channelUpdates));
          setLoaded(true);
        }
      })
      .catch((error: Error) => {
        if (active) setListError(error.message);
      });
    return () => {
      active = false;
    };
  }, [client, connected]);

  return {
    channels,
    payments,
    loaded,
    listError,
    trackChannel: (channel: ChannelInfo) => setChannels((current) => reconcile(current, [channel])),
    trackPayment: (payment: PaymentInfo) => setPayments((current) => reconcile(current, [payment])),
  };
}
