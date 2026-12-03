/**
 * Dogfood CLI for @fiber-pay/lsp.
 *
 * Commands:
 *   register   Register (or refresh) the tenant and print its info
 *   status     Show stored tenants and credential status
 *   channels   List hosted channels
 *   payments   List local payment/invoice records
 *   watch      Subscribe to client events for WATCH_SECONDS (default 10)
 *   journey    register → channels → payments → watch in one process
 *              (the full happy path; recommended for --mock since the mock
 *              node and its tokens live only for the process lifetime)
 *   open-channel [ckb]  Open a channel via external funding (devnet wallet;
 *              real mode only) and wait until it is ready
 *   receive <ckb>       Create an invoice on a ready channel and wait for
 *              the payment to settle
 *   pay <invoice>       Pay an invoice from a ready channel and wait for
 *              completion
 *   close <channelId>   Request channel close and wait until closed
 *
 * Modes:
 *   --mock     Start the bundled in-process mock LSP node and register
 *              against it. Runs fully offline; no channel/payment protocol.
 *   (default)  Real mode: requires env config for a live fnn v0.11.0-rc1
 *              LSP node on devnet/testnet:
 *                LSP_RPC_URL, LSP_NODE_PUBKEY, LSP_NETWORK_JSON (path to the
 *                operator-published network config JSON),
 *                LSP_OPERATOR_TOKEN (dev registration) or LSP_REGISTRATION_URL,
 *                CKB_RPC_URL (trusted CKB JSON-RPC), and optionally
 *                LSP_STORAGE_DIR, LSP_STORAGE_PASSWORD, LSP_WS_URL.
 *
 * State persists in LSP_STORAGE_DIR (default ./.lsp-demo-store), so running
 * `register` twice exercises the restore path, and killing the process
 * mid-flight exercises recovery on the next run.
 */
import { readFile } from 'node:fs/promises';
import {
  ckbToShannons,
  connectTenant,
  createCkbRpcChainProvider,
  createFiberLsp,
  createHttpTenantRegistration,
  createOperatorTenantRegistration,
  type FiberLspClient,
  type FiberLspConfig,
  FiberLspEvent,
  parseFiberLspConfig,
  shannonsToCkb,
  type TenantRegistration,
  waitForChannel,
  waitForChannelReady,
  waitForPayment,
} from '@fiber-pay/lsp';
import { FileStorage } from '@fiber-pay/lsp/node';
import { startMockLspNode } from '@fiber-pay/lsp/testing';
import { createDevnetWallet } from './wallet.js';

const args = process.argv.slice(2);
const command = args.find((a) => !a.startsWith('--')) ?? 'status';
const positional = args.filter((a) => !a.startsWith('--')).slice(1);
const mock = args.includes('--mock');

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing env ${name}. See the header comment of this file.`);
    process.exit(1);
  }
  return value;
}

function print(value: unknown): void {
  console.log(
    JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v), 2),
  );
}

async function watchEvents(client: FiberLspClient) {
  const seconds = Number(process.env.WATCH_SECONDS ?? 10);
  for (const event of Object.values(FiberLspEvent)) {
    client.on(event, (value) => {
      console.log(`[event] ${event}`);
      print(value);
    });
  }
  console.log(`[watch] listening for ${seconds}s ...`);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

function requireRealMode(): void {
  if (mock) {
    console.error('This command needs a real devnet LSP node (drop --mock).');
    process.exit(1);
  }
}

async function pickReadyChannel(client: FiberLspClient): Promise<`0x${string}`> {
  const channels = await client.listChannels();
  const ready = channels.find((c) => c.ready && !c.closed && c.channelId);
  if (!ready?.channelId) {
    throw new Error('No ready channel. Run open-channel first.');
  }
  return ready.channelId;
}

async function main() {
  const mockNode = mock ? await startMockLspNode() : undefined;

  let fiberLsp: FiberLspConfig;
  let registration: TenantRegistration;
  if (mockNode) {
    fiberLsp = mockNode.fiberLspConfig();
    registration = createOperatorTenantRegistration({
      rpcUrl: mockNode.url,
      token: mockNode.operatorToken,
    });
    console.log(`[mock] LSP node at ${mockNode.url}`);
  } else {
    // LSP_CONFIG_JSON (full operator-published config) takes precedence over
    // the individual LSP_RPC_URL / LSP_NODE_PUBKEY / LSP_NETWORK_JSON vars.
    if (process.env.LSP_CONFIG_JSON) {
      fiberLsp = parseFiberLspConfig(
        JSON.parse(await readFile(process.env.LSP_CONFIG_JSON, 'utf8')),
      );
    } else {
      const networkJson = JSON.parse(await readFile(required('LSP_NETWORK_JSON'), 'utf8'));
      fiberLsp = parseFiberLspConfig({
        rpcUrl: required('LSP_RPC_URL'),
        ...(process.env.LSP_WS_URL ? { wsUrl: process.env.LSP_WS_URL } : {}),
        nodePublicKey: required('LSP_NODE_PUBKEY'),
        network: networkJson,
      });
    }
    registration = process.env.LSP_REGISTRATION_URL
      ? createHttpTenantRegistration({ url: process.env.LSP_REGISTRATION_URL })
      : createOperatorTenantRegistration({
          rpcUrl: fiberLsp.rpcUrl,
          token: required('LSP_OPERATOR_TOKEN'),
        });
  }

  const storageDir = process.env.LSP_STORAGE_DIR ?? './.lsp-demo-store';
  const lsp = createFiberLsp({
    storage: new FileStorage({
      dir: storageDir,
      onUnlock: ({ reason }) => {
        console.log(`[storage] unlock requested (${reason}) for ${storageDir}`);
        return process.env.LSP_STORAGE_PASSWORD ?? '';
      },
    }),
    chain: createCkbRpcChainProvider({
      rpcUrl: mock ? 'http://127.0.0.1:0/unused-in-mock' : required('CKB_RPC_URL'),
    }),
    onConfirm: (request) => {
      console.log(`[confirm] ${request.kind}`, request.details ?? '');
      return true; // demo auto-approves; real apps must ask the user
    },
    pollIntervalMs: 1000,
  });

  if (command === 'status') {
    const tenants = await lsp.listTenants();
    console.log(`Stored tenants (${tenants.length}):`);
    print(tenants);
  } else {
    const session = await connectTenant(lsp, { fiberLsp, registration });
    console.log(
      `[session] tenant ${session.tenant.tenantId} ` +
        `(${session.restored ? 'restored' : 'newly registered'}, credential ${session.tenant.credentialStatus})`,
    );

    switch (command) {
      case 'register':
        print(session.tenant);
        break;
      case 'channels':
        print(await session.client.listChannels());
        break;
      case 'payments':
        print(await session.client.listPayments());
        break;
      case 'journey': {
        console.log('--- channels ---');
        print(await session.client.listChannels());
        console.log('--- payments ---');
        print(await session.client.listPayments());
        console.log('--- watch ---');
        await watchEvents(session.client);
        break;
      }
      case 'watch':
        await watchEvents(session.client);
        break;
      case 'open-channel': {
        requireRealMode();
        const wallet = await createDevnetWallet({
          ckbRpcUrl: required('CKB_RPC_URL'),
          lspRpcUrl: fiberLsp.rpcUrl,
          lspReadToken: required('LSP_OPERATOR_TOKEN'),
          accountIndex: Number(process.env.LSP_WALLET_ACCOUNT_INDEX ?? 6),
          ...(positional[0] ? { fundingAmount: ckbToShannons(positional[0]) } : {}),
        });
        let opening = await session.client.openChannel({ wallet });
        console.log(`[open] operation ${opening.operationId} state ${opening.state}`);
        while (opening.needsWallet) {
          opening = await session.client.openChannel({ wallet });
        }
        const ready = await waitForChannelReady(
          session.client,
          { operationId: opening.operationId },
          { timeoutMs: 600_000 },
        );
        console.log('[open] channel ready');
        print(ready);
        break;
      }
      case 'receive': {
        const amount = ckbToShannons(positional[0] ?? '1');
        const channelId = await pickReadyChannel(session.client);
        const { invoice, paymentHash } = await session.client.createInvoice({
          channelId,
          amount,
          description: 'fiber-pay lsp dogfood demo',
        });
        console.log(`[receive] invoice for ${shannonsToCkb(amount)} CKB:`);
        console.log(invoice);
        console.log('[receive] waiting for payment ...');
        const paid = await waitForPayment(
          session.client,
          { paymentHash },
          { timeoutMs: Number(process.env.RECEIVE_TIMEOUT_MS ?? 300_000) },
        );
        console.log('[receive] payment settled');
        print(paid);
        break;
      }
      case 'pay': {
        const invoice = positional[0];
        if (!invoice) throw new Error('Usage: pay <invoice>');
        const channelId = await pickReadyChannel(session.client);
        const parsed = session.client.parseInvoice(invoice);
        console.log(
          `[pay] paying ${parsed.amount != null ? shannonsToCkb(parsed.amount) : '?'} CKB from channel ${channelId}`,
        );
        const sent = await session.client.payInvoice({
          channelId,
          invoice,
          maxFee: ckbToShannons(process.env.MAX_FEE_CKB ?? '1'),
        });
        const donePayment = await waitForPayment(
          session.client,
          { operationId: sent.operationId },
          { timeoutMs: 300_000 },
        );
        console.log('[pay] payment complete');
        print(donePayment);
        break;
      }
      case 'close': {
        const channelId = positional[0] as `0x${string}` | undefined;
        if (!channelId) throw new Error('Usage: close <channelId>');
        const closing = await session.client.closeChannel(channelId);
        console.log(`[close] requested, state ${closing.state}`);
        const closed = await waitForChannel(
          session.client,
          { channelId, until: (c) => c.closed },
          { timeoutMs: 600_000 },
        );
        console.log('[close] channel closed and refunds verified');
        print(closed);
        break;
      }
      default:
        console.error(`Unknown command: ${command}`);
        process.exitCode = 1;
    }
    await session.client.cleanup();
  }

  await mockNode?.close();
}

main().catch((error) => {
  console.error(`[error] ${error?.code ?? ''} ${error?.message ?? error}`);
  process.exit(1);
});
