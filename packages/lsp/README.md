# @fiber-pay/lsp

> ⚠️ **Experimental — devnet/testnet only.** This package wraps
> [`fiber-lsp-sdk`](https://github.com/joii2020/fiber-lsp-sdk-ts), which targets
> **Hosted LSP in [fnn v0.11.0-rc1](https://github.com/nervosnetwork/fiber/releases/tag/v0.11.0-rc1)**.
> That node release is a release candidate and is **not for mainnet**. APIs may
> change without notice while upstream is in RC.

Fiber Hosted LSP client for the fiber-pay toolchain. It lets browser and Node.js
apps register LSP tenants, open payment channels via external funding, send and
receive payments, and recover interrupted operations — without running a local
`fnn` node.

## What this package adds

The full `fiber-lsp-sdk` API is re-exported (`fiberlsp`, `FiberLspClient`,
storages, events, errors, all types). On top of that, everything below was
driven by dogfooding real consumers (see
[docs/lsp-dogfooding.md](https://github.com/RetricSu/fiber-pay/blob/master/docs/lsp-dogfooding.md)):

| Export | Why it exists |
| --- | --- |
| `FileStorage` (from `@fiber-pay/lsp/node`) | Persistent `Storage` for Node.js: single-file store with atomic CAS commits (fsync + rename), scrypt+AES-256-GCM sealed root keys, and cross-process `withLock`. |
| `connectTenant(lsp, opts)` | One-call session bootstrap: restore-or-register, refresh expired credentials in place, return a `TenantSession` with `close()` / `Symbol.asyncDispose`. |
| `createHttpTenantRegistration` / `createOperatorTenantRegistration` | Tenant registration via your backend over JSON HTTP (surfacing server error details), or direct operator-token registration for devnet/testnet tooling. |
| `createTenantRegistrationHandler` / `createLspRpcProxyHandler` / `createCkbRpcProxyHandler` (from `@fiber-pay/lsp/server`) | Web-Fetch backend kit for browser wallets: origin/method allowlists, opt-in CORS (`cors: true`), bounded single JSON-RPC 2.0 parsing, custom authorization rejections, constant-time `forbiddenTokens` guard against operator-token passthrough, `onError` observability, and redacted upstream errors. |
| `createPlainCkbFundingWallet` / `verifyPlainCkbFundingTransaction` / `buildPlainCkbFundingTerms` | Signer-agnostic plain-CKB external funding verification and wallet builder (terms re-verification, live plain-CKB UTXO checks, owner/change separation, `counterpartyCellDeps` support for JoyID/Passkey/Omnilock, fee/debit caps, TOCTOU snapshot & single-use approval binding, storage lock guard, post-sign raw-tx immutability check). |
| `@fiber-pay/lsp/ccc` | Optional `@ckb-ccc/core` adapter (optional peerDependency): `createCccPlainCkbFundingWallet` for JoyID/Passkey/OmniLock/CCC signers (auto-resolving lock & counterparty cell deps), `createCccStorageFundingAccount` for encrypted `BrowserStorage`/`FileStorage` secp256k1 accounts, plus `createCccSecp256k1FundingWallet`, `signCccSecp256k1FundingTransaction`, and `resolveCccSecp256k1FundingDep`. |
| `fetchLspFundingPolicy` / `resolveSecp256k1FundingDep` | Fetch LSP `node_info` counterparty lock & auto-accept funding limits (with JSON codec) and resolve the CKB genesis secp256k1 `dep_group` CellDep over plain JSON-RPC. |
| `describeConfirmation(request, options?)` | Format signer-verified operations, exact amounts, fee caps, peer, channel, and risk warnings for user approval UIs. |
| `createCkbRpcChainProvider({ rpcUrl })` | Ready-made `ChainProvider` over any trusted CKB JSON-RPC endpoint (committed-only txs, spent-input resolution, median time, custom `headers`, `timeoutMs`). |
| `parseFiberLspConfig` / `toFiberLspConfigJson` | Validated JSON codec for `FiberLspConfig` (reviving `minimumShutdownFee` bigint and front-loading URL/hex/script checks). |
| `openChannelAndWait` / `closeChannelAndWait` / `createInvoiceAndWait` / `payInvoiceAndWait` | End-to-end channel and payment lifecycle helpers built on `waitForChannel`, `waitForChannelReady`, `waitForChannelClosed`, and `waitForPayment` (version-ordered reconciliation, `AbortSignal`, timeouts). |
| `ckbToShannons` / `shannonsToCkb` | Strict decimal CKB ↔ shannon bigint conversion. |
| `createFiberLsp(options)` | Factory emitting a one-time experimental warning (`quiet: true` to opt out). |
| `LSP_TARGET` | Machine-readable target info (`fnn`, `sdk`, `networks`, `mainnetReady: false`). |
| `@fiber-pay/lsp/testing` | `startMockLspNode()` — in-process mock of the LSP node RPC boundary (`lsp_register_tenant`, `node_info`, `lsp_get_status`, `revokeTokens`, custom `handlers`) for tests and offline demos. |

## Install

```sh
npm install @fiber-pay/lsp
```

Node.js apps require Node.js 24 or later (matching upstream `fiber-lsp-sdk@0.1.1`).

## Quick start (Node.js)

```ts
import { readFile } from 'node:fs/promises';
import {
  connectTenant,
  createCkbRpcChainProvider,
  createFiberLsp,
  createOperatorTenantRegistration,
  describeConfirmation,
  parseFiberLspConfig,
  type ConfirmationRequest,
} from '@fiber-pay/lsp';
import { FileStorage } from '@fiber-pay/lsp/node'; // Node-only; browsers use BrowserStorage

// Operator-published JSON config (rpcUrl, optional wsUrl, nodePublicKey, network).
const fiberLsp = parseFiberLspConfig(
  JSON.parse(await readFile('./lsp-config.json', 'utf8')),
);

async function confirmOperation(request: ConfirmationRequest): Promise<boolean> {
  const summary = describeConfirmation(request, { lspPublicKey: fiberLsp.nodePublicKey });
  // Present summary.title, summary.fields, and summary.warning to the user.
  // Return true only after explicit approval.
  console.log(summary.title, summary.fields);
  return promptUserToApprove(summary);
}

const lsp = createFiberLsp({
  storage: new FileStorage({
    dir: './lsp-store',
    // Use a real secret beyond local devnet; an empty password provides obfuscation only.
    onUnlock: () => process.env.LSP_STORAGE_PASSWORD!,
  }),
  chain: createCkbRpcChainProvider({ rpcUrl: process.env.CKB_RPC_URL! }),
  onConfirm: confirmOperation,
});

const session = await connectTenant(lsp, {
  fiberLsp,
  // Devnet/testnet only; never embed operator tokens in end-user clients.
  registration: createOperatorTenantRegistration({
    rpcUrl: fiberLsp.rpcUrl,
    token: () => process.env.LSP_OPERATOR_TOKEN!,
  }),
});

try {
  console.log('Tenant:', session.tenant.tenantId);
  console.log('Channels:', await session.client.listChannels());
} finally {
  // Always close the session so background polling timers exit cleanly.
  await session.close();
}
```

A complete runnable CLI lives in
[`examples/lsp-tenant-demo`](https://github.com/RetricSu/fiber-pay/tree/master/examples/lsp-tenant-demo),
including an offline mode against the bundled mock node
(`pnpm --filter lsp-tenant-demo demo:mock`).

## Opening channels & sending / receiving payments

Use `fetchLspFundingPolicy`, `resolveSecp256k1FundingDep`, and
`createPlainCkbFundingWallet` to verify every external funding transaction
independently before signing — then drive the full lifecycle with
`openChannelAndWait`, `createInvoiceAndWait`, `payInvoiceAndWait`, and
`closeChannelAndWait`:

```ts
import {
  ckbToShannons,
  closeChannelAndWait,
  createInvoiceAndWait,
  createPlainCkbFundingWallet,
  fetchLspFundingPolicy,
  openChannelAndWait,
  payInvoiceAndWait,
  resolveSecp256k1FundingDep,
} from '@fiber-pay/lsp';

// 1. Discover LSP counterparty lock & limits (typically done on your server).
const policy = await fetchLspFundingPolicy({
  rpcUrl: fiberLsp.rpcUrl,
  token: operatorToken,
});

// 2. Resolve the CKB genesis secp256k1 dep_group (or supply your wallet's lock deps).
const { cellDep: secp256k1Dep } = await resolveSecp256k1FundingDep({
  ckbRpcUrl,
});

// 3. Build a signer-agnostic FundingWallet.
//    If your wallet uses a non-default lock (JoyID, Passkey, Omnilock), put your
//    lock's deps in `fundingLockScriptCellDeps` and pass `counterpartyCellDeps: [secp256k1Dep]`.
const wallet = createPlainCkbFundingWallet({
  fundingAmount: ckbToShannons('1000'),
  remoteFundingAmount: policy.remoteFundingAmount,
  minimumFundingAmount: policy.minimumFundingAmount,
  fundingLockScript: myLockScript,
  fundingLockScriptCellDeps: [secp256k1Dep],
  counterpartyLock: policy.counterpartyLock,
  chain,
  sign: async (tx) => signOnlyMyInputs(tx),
});

const ready = await openChannelAndWait(session.client, { wallet, timeoutMs: 600_000 });

// Receive an invoice and wait until settled.
await createInvoiceAndWait(session.client, {
  channelId: ready.channelId!,
  amount: ckbToShannons('5'),
  onInvoice: ({ invoice }) => console.log('Share invoice:', invoice),
});

// Pay an invoice and wait until local reconciliation completes.
await payInvoiceAndWait(session.client, {
  channelId: ready.channelId!,
  invoice: boltInvoice,
  maxFee: ckbToShannons('1'),
});

// Cooperatively close and wait until both refunds verify on chain.
await closeChannelAndWait(session.client, ready.channelId!, { timeoutMs: 600_000 });
```

### Using `@fiber-pay/lsp/ccc` (optional `@ckb-ccc/core` adapter)

If your app uses `@ckb-ccc/core` (JoyID, Passkey, MetaMask/OmniLock, UTXO Global,
or an encrypted browser/Node funding key), import from `@fiber-pay/lsp/ccc` to
skip all CCC witness/dep boilerplate:

```ts
import { ckbToShannons, openChannelAndWait } from '@fiber-pay/lsp';
import {
  createCccPlainCkbFundingWallet,
  createCccStorageFundingAccount,
} from '@fiber-pay/lsp/ccc';

// Option A: Any connected CCC Signer (JoyID, Passkey, OmniLock, etc.)
// Automatically resolves lock cell deps and counterpartyCellDeps.
const signerWallet = await createCccPlainCkbFundingWallet({
  signer: cccSigner,
  policy, // LspFundingPolicy or LspFundingPolicyJson from your backend
  fundingAmount: ckbToShannons('1000'),
  chain,
});

// Option B: Encrypted secp256k1 account stored inside BrowserStorage / FileStorage
const account = await createCccStorageFundingAccount({
  storage: wallet.storage,
  chain,
  // Browser same-origin proxy (use an absolute URL such as process.env.CKB_RPC_URL in Node.js)
  ckbRpcUrl: new URL('/api/ckb', location.origin).href,
  policy,
});
console.log('Deposit CKB to:', account.address);
const ready = await openChannelAndWait(wallet.client, {
  wallet: account.createWallet(ckbToShannons('1000')),
});
```

`@ckb-ccc/core` is an optional peer dependency imported only by
`@fiber-pay/lsp/ccc`, so non-CCC apps never bundle it.

## Hosted LSP in a browser

Browser wallets pair three Fetch-compatible handlers from `@fiber-pay/lsp/server`
with `@fiber-pay/react/lsp` on the client:

```ts
import { createOperatorTenantRegistration } from '@fiber-pay/lsp';
import {
  createCkbRpcProxyHandler,
  createLspRpcProxyHandler,
  createTenantRegistrationHandler,
} from '@fiber-pay/lsp/server';

const origin = 'https://wallet.example';
const operatorToken = () => process.env.LSP_OPERATOR_TOKEN!;

// 1. Mount at POST /api/lsp/register
export const handleRegister = createTenantRegistrationHandler({
  origin,
  registration: createOperatorTenantRegistration({
    rpcUrl: operatorRpcUrl,
    token: operatorToken,
  }),
  authorize: async (request, proof) => {
    const ok = await authorizeSigner(request, proof.root_signer_pubkey);
    return ok ? { allowed: true } : { allowed: false, status: 403, error: 'Unauthorized' };
  },
  onError: (err) => console.error('[lsp/register]', err),
});

// 2. Mount at POST /api/lsp/rpc (forwards DEFAULT_LSP_PROXY_METHODS, blocks operatorToken)
export const handleLspRpc = createLspRpcProxyHandler({
  origin,
  rpcUrl: operatorRpcUrl,
  forbiddenTokens: operatorToken,
  onError: (err, { method }) => console.error(`[lsp/rpc:${method}]`, err),
});

// 3. Mount at POST /api/ckb (forwards DEFAULT_CKB_PROXY_METHODS, strips browser auth)
export const handleCkbRpc = createCkbRpcProxyHandler({
  origin,
  rpcUrl: trustedCkbRpcUrl,
  headers: () => (process.env.CKB_API_KEY ? { 'x-api-key': process.env.CKB_API_KEY } : {}),
});
```

- **Same-origin vs cross-origin (CORS)**: by default (`cors: false`), all three
  handlers enforce **same-origin `POST`** requests (rejecting `OPTIONS` with 405
  and omitting `Access-Control-Allow-Origin`). If your frontend and API live on
  different origins (e.g. `https://app.example` calling `https://api.example`),
  pass `cors: true` (and `corsAllowHeaders: ['x-lsp-enrollment']` for any custom
  headers). `Access-Control-Allow-Credentials` is intentionally omitted; use
  header-based authentication rather than cookies.
- **Signing WebSocket (`wsUrl`)**: in addition to the three HTTP endpoints above,
  expose the LSP node's signing WebSocket (`wss://...` in production, behind TLS
  termination that preserves the `Sec-WebSocket-Protocol` subprotocol carrying
  the tenant credential) in the config returned to the browser.

### Vite bundler configuration (required)

The upstream `fiber-lsp-sdk` signer uses top-level `await` and loads its WASM
binary relative to `import.meta.url`. In Vite apps, add both settings below to
`vite.config.ts` so Vite does not break WASM loading during dependency
pre-bundling:

```ts
export default defineConfig({
  optimizeDeps: {
    exclude: ['@fiber-pay/lsp', '@fiber-pay/react/lsp', 'fiber-lsp-sdk'],
  },
  build: {
    target: 'es2022',
  },
});
```

Serve the emitted `.wasm` asset with `application/wasm` on a secure origin
(`https://` or `localhost` / `127.0.0.1`, required by Web Crypto and Web Locks).
`@fiber-pay/react/lsp` provides both `useHostedLsp` (encrypted session,
precomputed `confirmation.summary`, structured `errorCode`, in-session
`refreshCredential`) and `useHostedLspActivity` (event + snapshot
reconciliation, balances, `canTransact`, `canCloseChannel`).

See the complete working reference in
[`examples/lsp-web-wallet`](https://github.com/RetricSu/fiber-pay/tree/master/examples/lsp-web-wallet).

## Verification

Integration tests drive the real `fiber-lsp-sdk` (WASM signer, recovery loop,
RPC transport) against `startMockLspNode()` over real HTTP: registration,
restart and restore, expired-credential refresh, and wrong-password rejection —
no external infrastructure needed. Channel open / invoice / payment protocol
flows require a live fnn v0.11.0-rc1 devnet LSP node and are exercised via the
demo and browser wallet E2E scripts. Full matrix:
[docs/lsp-dogfooding.md](https://github.com/RetricSu/fiber-pay/blob/master/docs/lsp-dogfooding.md).

## Versioning policy

This package is versioned **independently** of the other `@fiber-pay/*`
packages: it tracks the `fiber-lsp-sdk` RC cadence, while the rest of the
toolchain targets stable fnn releases (currently v0.10.1). Expect frequent
minor bumps as upstream RCs land.

When updating `fiber-lsp-sdk`, verify that `closeChannel` checks both settled
commitment lanes and confirms the funding output is live before asking for
cooperative close approval. Rerun the
[live browser wallet test](https://github.com/RetricSu/fiber-pay/blob/master/examples/lsp-web-wallet/README.md#reproduce-the-browser-checks)
to verify closing with an unpaid invoice and confirming the refunds on chain.

## Compatibility

- Node.js `>=24` (matches upstream `fiber-lsp-sdk@0.1.1`); modern browsers with
  ESM, top-level `await`, BigInt, Web Crypto, IndexedDB, and Web Locks
- Upstream target: fnn `v0.11.0-rc1` Hosted LSP (devnet/testnet), via
  `fiber-lsp-sdk@0.1.1`
