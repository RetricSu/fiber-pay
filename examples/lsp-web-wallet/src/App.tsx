import {
  ckbToShannons,
  createCkbRpcChainProvider,
  createHttpTenantRegistration,
  type FiberLspConfig,
  parseFiberLspConfig,
  shannonsToCkb,
} from '@fiber-pay/lsp';
import { useHostedLsp } from '@fiber-pay/react/lsp';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useActivity } from './activity.js';
import { Confirmation } from './Confirmation.js';
import type { WalletConfig } from './config.js';
import type { createFundingAccount } from './funding-wallet.js';

const registrationUrl = '/api/lsp/register';
const channelAmountKey = 'web-wallet/funding-amount';
const invoiceExpirySeconds = 5 * 60;
const ckb = (value: bigint) => `${shannonsToCkb(value)} CKB`;
const textError = (error: unknown) => (error instanceof Error ? error.message : String(error));
type Runtime = ReturnType<typeof useHostedLsp>;

export function App({ config }: { config: WalletConfig }) {
  const chain = useMemo(() => createCkbRpcChainProvider({ rpcUrl: '/api/ckb' }), []);
  const lsp = useMemo(() => parseFiberLspConfig(config.lsp), [config.lsp]);
  const runtime = useHostedLsp({
    storageName: `fiber-web-wallet/${lsp.network.currency}/${lsp.nodePublicKey}`,
    fiberLsp: lsp,
    chain,
    signingPolicy: 'manual',
    confirmationTimeoutMs: config.confirmationTimeoutMs,
    pollIntervalMs: 1000,
    webSocketPollIntervalMs: 2500,
    quiet: true,
  });

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = String(data.get('password') ?? '');
    const enrollment = String(data.get('enrollment') ?? '');
    form.reset();
    await runtime.unlock(
      password,
      createHttpTenantRegistration({
        url: registrationUrl,
        headers: { 'x-lsp-enrollment': enrollment },
      }),
    );
  }

  const network = config.funding
    ? lsp.network.currency === 'Fibd'
      ? 'Devnet'
      : 'Testnet'
    : 'Local mock';
  return (
    <div className="shell">
      <header className="masthead">
        <a className="wordmark" href="/" aria-label="Fiber Wallet home">
          <span className="mark" aria-hidden="true">
            F
          </span>{' '}
          Fiber Wallet
        </a>
        <div className="actions">
          <span className="network">{network}</span>
          {runtime.wallet && (
            <button type="button" onClick={runtime.lock}>
              Lock wallet
            </button>
          )}
        </div>
      </header>
      <main>
        {runtime.wallet ? (
          <UnlockedWallet
            runtime={runtime}
            wallet={runtime.wallet}
            network={lsp.network}
            funding={config.funding}
            chain={chain}
          />
        ) : (
          <section className="unlock">
            <div>
              <h1>Hosted wallet</h1>
              <p className="lede">
                Open a Fiber channel, receive invoices and send payments. Your keys stay in this
                browser.
              </p>
              <p className="muted">
                Use devnet or testnet funds. Keep this browser profile and its data to recover your
                wallet.
              </p>
            </div>
            <form className="unlock-form" onSubmit={(event) => void unlock(event)}>
              <h2>Unlock or create</h2>
              <label>
                Wallet password
                <input
                  name="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  minLength={8}
                  placeholder="At least 8 characters"
                />
              </label>
              <label>
                Enrollment code
                <input
                  name="enrollment"
                  type="password"
                  autoComplete="off"
                  placeholder="For registration or credential renewal"
                />
              </label>
              {runtime.error && (
                <p role="alert" className="notice error">
                  {runtime.error}
                </p>
              )}
              <button type="submit" className="primary" disabled={runtime.status === 'unlocking'}>
                {runtime.status === 'unlocking' ? 'Unlocking…' : 'Unlock or create wallet'}
              </button>
              <p className="muted">
                Use the same password after a refresh. A valid existing tenant can unlock without an
                enrollment code.
              </p>
            </form>
          </section>
        )}
      </main>
      {runtime.confirmation && (
        <Confirmation
          key={runtime.confirmation.expiresAt}
          pending={runtime.confirmation}
          lspPublicKey={lsp.nodePublicKey}
        />
      )}
    </div>
  );
}

function UnlockedWallet({
  runtime,
  wallet,
  network,
  funding,
  chain,
}: {
  runtime: Runtime;
  wallet: NonNullable<Runtime['wallet']>;
  network: FiberLspConfig['network'];
  funding: WalletConfig['funding'];
  chain: ReturnType<typeof createCkbRpcChainProvider>;
}) {
  const { client, tenant, storage } = wallet;
  const { channels, payments, loaded, listError, trackChannel, trackPayment } = useActivity(
    client,
    runtime.connection === 'connected',
  );
  const [account, setAccount] = useState<Awaited<ReturnType<typeof createFundingAccount>>>();
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState<string>();
  const [invoice, setInvoice] = useState<string>();
  const [amount, setAmount] = useState(() =>
    funding
      ? shannonsToCkb(
          BigInt(funding.minimum) > 100_000_000_000n ? BigInt(funding.minimum) : 100_000_000_000n,
        )
      : '',
  );
  const ready = channels.find((channel) => channel.ready && !channel.closed);
  const opening = channels.find(
    (channel) => !channel.ready && !channel.closed && !channel.failureReason,
  );
  const pendingTransfers = payments.filter((payment) => !payment.complete);
  const hasPendingPayment = pendingTransfers.length > 0;
  const awaitingInvoicePayment =
    hasPendingPayment &&
    pendingTransfers.every(
      (payment) => payment.direction === 'incoming' && payment.status === 'Open',
    );
  const connected = runtime.connection === 'connected';
  const disabled = busy || !connected || !loaded;
  const outcome =
    runtime.confirmationOutcome === 'expired'
      ? 'Signature approval expired.'
      : runtime.confirmationOutcome === 'rejected'
        ? 'Signature declined.'
        : undefined;

  useEffect(() => {
    if (!funding) return;
    let active = true;
    void import('./funding-wallet.js')
      .then(({ createFundingAccount }) => createFundingAccount(storage, chain, funding))
      .then((result) => {
        if (active) setAccount(result);
      })
      .catch((failure) => {
        if (active) setError(textError(failure));
      });
    void storage
      .get<string>(channelAmountKey)
      .then((value) => {
        if (active && value) setAmount(value);
      })
      .catch((failure) => {
        if (active) setError(textError(failure));
      });
    return () => {
      active = false;
    };
  }, [storage, chain, funding]);

  async function run(action: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await action();
    } catch (failure) {
      // A lost send response can leave a locally persisted authorization without an event.
      const recorded = await client.listPayments().catch(() => []);
      for (const payment of recorded) trackPayment(payment);
      if (
        !(
          failure &&
          typeof failure === 'object' &&
          'code' in failure &&
          failure.code === 'REJECTED'
        )
      ) {
        setError(textError(failure));
      }
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  async function copy(value: string, kind: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(`${kind} copied.`);
    } catch {
      setError('Clipboard access is unavailable. Select and copy the displayed value.');
    }
  }

  function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!account) return;
    void run(async () => {
      const fundingWallet = account.wallet(ckbToShannons(amount));
      if (!opening) await storage.commit([{ key: channelAmountKey, value: amount }]);
      const result = await client.openChannel({ wallet: fundingWallet, newChannel: !opening });
      trackChannel(result);
      setNotice(
        result.needsWallet
          ? 'Channel recorded. Resume funding when the signing exchange is ready.'
          : 'Channel submitted. Watch for on-chain funding confirmation.',
      );
    });
  }

  function receive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready?.channelId) return;
    const value = String(new FormData(event.currentTarget).get('receive') ?? '');
    const channelId = ready.channelId;
    void run(async () => {
      const result = await client.createInvoice({
        channelId,
        amount: ckbToShannons(value),
        expirySeconds: invoiceExpirySeconds,
      });
      trackPayment(result);
      setInvoice(result.invoice);
      setNotice('Invoice created. Keep the wallet unlocked for settlement.');
    });
  }

  function pay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready?.channelId || hasPendingPayment) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const channelId = ready.channelId;
    void run(async () => {
      const result = await client.payInvoice({
        channelId,
        invoice: String(data.get('invoice') ?? '').trim(),
        maxFee: ckbToShannons(String(data.get('maxFee') ?? '')),
      });
      trackPayment(result);
      form.reset();
      setNotice('Payment submitted. Follow its status in activity.');
    });
  }

  return (
    <>
      <section className="overview">
        <div>
          <h1>Your wallet</h1>
          <p className="muted" data-testid="tenant">
            Tenant <code>{tenant.tenantId}</code>
          </p>
        </div>
        <div className="session">
          <output data-testid="connection">{runtime.connection ?? 'connecting'}</output>
          <span className="muted">{wallet.restored ? 'Wallet restored' : 'Wallet registered'}</span>
        </div>
      </section>
      {account && (
        <section className="deposit" aria-label="Funding address">
          <div>
            <strong>Funding address</strong>
            <p className="mono" data-testid="funding-address">
              {account.address}
            </p>
          </div>
          <button type="button" onClick={() => void copy(account.address, 'Address')}>
            Copy address
          </button>
        </section>
      )}
      <div className="feedback" aria-live="polite">
        {(outcome ?? notice ?? copied) && <p className="notice">{outcome ?? notice ?? copied}</p>}
        {(runtime.error ?? error ?? listError) && (
          <p role="alert" className="notice error">
            {runtime.error ?? error ?? listError}
          </p>
        )}
        {(!connected || error || runtime.error) && !runtime.confirmation && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setError(undefined);
              setNotice(undefined);
              runtime.resume();
            }}
          >
            Resume connection
          </button>
        )}
      </div>
      <div className="workspace">
        <div className="workflows">
          <section aria-labelledby="channel-title">
            <h2 id="channel-title">Channels</h2>
            {!funding ? (
              <p className="muted">Connect a live LSP node to open a funded channel.</p>
            ) : (
              <form className="funding-form" onSubmit={open}>
                <label>
                  Contribution in CKB
                  <input
                    inputMode="decimal"
                    required
                    value={amount}
                    disabled={disabled || !!ready || !!opening}
                    onChange={(event) => setAmount(event.currentTarget.value)}
                  />
                </label>
                <button
                  type="submit"
                  className="primary"
                  disabled={disabled || !account || !!ready || (!!opening && !opening.needsWallet)}
                >
                  {opening?.needsWallet ? 'Resume funding' : 'Open channel'}
                </button>
              </form>
            )}
            {channels.length === 0 ? (
              <p className="muted">
                Fund the address with {network.currency === 'Fibd' ? 'devnet' : 'testnet'} CKB to
                open a channel.
              </p>
            ) : (
              <ul className="records" aria-label="Channel records">
                {channels.map((channel) => {
                  const id = channel.channelId;
                  return (
                    <li key={channel.operationId}>
                      <div className="record-title">
                        <strong>
                          {channel.closed
                            ? 'Closed'
                            : channel.ready
                              ? 'Ready'
                              : channel.state === 'Closed'
                                ? 'Verifying close'
                                : channel.state}
                        </strong>
                        {channel.ready && !channel.closed && id && (
                          <button
                            type="button"
                            disabled={disabled || (hasPendingPayment && !awaitingInvoicePayment)}
                            onClick={() =>
                              void run(async () => {
                                trackChannel(await client.closeChannel(id));
                              })
                            }
                          >
                            Close channel
                          </button>
                        )}
                      </div>
                      <code>{id ?? channel.operationId}</code>
                      {!channel.closed && (
                        <p>
                          Send {ckb(channel.localBalance)} · Receive {ckb(channel.remoteBalance)}
                        </p>
                      )}
                      {channel.failureReason && <p className="error">{channel.failureReason}</p>}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
          <section aria-labelledby="transfers-title">
            <h2 id="transfers-title">Transfers</h2>
            {!ready && <p className="muted">A ready channel enables payments and invoices.</p>}
            {hasPendingPayment && (
              <p className="muted">
                {awaitingInvoicePayment
                  ? 'An invoice is open. Transfers resume when it is paid or expires. Closing the channel ends receipt through it.'
                  : 'A transfer is pending. Keep the wallet unlocked while it reconciles.'}
              </p>
            )}
            <div className="transfers">
              <form onSubmit={receive}>
                <h3>Receive</h3>
                <label>
                  Amount in CKB
                  <input
                    name="receive"
                    inputMode="decimal"
                    defaultValue="5"
                    required
                    disabled={disabled || !ready}
                  />
                </label>
                <button type="submit" disabled={disabled || !ready || hasPendingPayment}>
                  Create invoice
                </button>
                <p className="muted">
                  New invoices expire after {invoiceExpirySeconds / 60} minutes.
                </p>
              </form>
              <form onSubmit={pay}>
                <h3>Send</h3>
                <label>
                  Invoice
                  <textarea name="invoice" rows={2} required disabled={disabled || !ready} />
                </label>
                <label>
                  Maximum fee in CKB
                  <input
                    name="maxFee"
                    inputMode="decimal"
                    defaultValue="1"
                    required
                    disabled={disabled || !ready}
                  />
                </label>
                <button
                  type="submit"
                  className="primary"
                  disabled={disabled || !ready || hasPendingPayment}
                >
                  Pay invoice
                </button>
              </form>
            </div>
            {invoice && (
              <div className="invoice">
                <label>
                  Share invoice
                  <textarea readOnly value={invoice} rows={3} />
                </label>
                <button type="button" onClick={() => void copy(invoice, 'Invoice')}>
                  Copy invoice
                </button>
              </div>
            )}
          </section>
        </div>
        <section className="activity" aria-labelledby="activity-title">
          <h2 id="activity-title">Payment activity</h2>
          {payments.length === 0 ? (
            <p className="muted">Invoices and payments will appear here.</p>
          ) : (
            <ul className="records" aria-label="Payment records">
              {[...payments].reverse().map((payment) => (
                <li key={payment.operationId}>
                  <div className="record-title">
                    <strong>
                      {payment.direction === 'incoming' ? 'Incoming' : 'Outgoing'} ·{' '}
                      {ckb(payment.amount)}
                    </strong>
                    <span>
                      {payment.status}
                      {payment.complete ? ' · Complete' : ''}
                    </span>
                  </div>
                  <code>{payment.paymentHash ?? payment.operationId}</code>
                  {payment.fee !== undefined && <p>Fee {ckb(payment.fee)}</p>}
                  {payment.failureReason && <p className="error">{payment.failureReason}</p>}
                  {payment.direction === 'incoming' && payment.invoice && (
                    <button type="button" onClick={() => setInvoice(payment.invoice)}>
                      Show invoice
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}
