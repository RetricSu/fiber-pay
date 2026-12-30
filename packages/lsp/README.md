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
driven by dogfooding a real consumer (see
[docs/lsp-dogfooding.md](../../docs/lsp-dogfooding.md)):

| Export | Why it exists |
| --- | --- |
| `FileStorage` (from `@fiber-pay/lsp/node`) | Upstream ships no persistent Storage for Node.js. Single-file store with atomic CAS commits (fsync + rename), scrypt+AES-256-GCM sealed root keys, and cross-process `withLock`. Tenants survive restarts. |
| `connectTenant(lsp, opts)` | One-call session bootstrap: restore-or-register, refresh expired credentials in place, return a ready client with background recovery. |
| `createHttpTenantRegistration({ url })` | Registration via your backend over plain JSON HTTP. |
| `createTenantRegistrationHandler` / `createLspRpcProxyHandler` / `createCkbRpcProxyHandler` (from `@fiber-pay/lsp/server`) | Complete Web-Fetch backend kit for browser wallets: origin/method allowlists, bounded single JSON-RPC 2.0 parsing, custom authorization rejections, constant-time operator-token passthrough protection, `onError` observability, and redacted upstream error responses. |
| `createPlainCkbFundingWallet` / `verifyPlainCkbFundingTransaction` / `buildPlainCkbFundingTerms` | Signer-agnostic plain-CKB external funding verification and wallet builder (terms re-verification, live plain-CKB UTXO checks, owner/change separation, fee/debit caps, single-use approval binding, storage lock guard, post-sign raw-tx immutability check) — works with CCC, Passkey, JoyID, or server keys without pulling wallet libraries into `@fiber-pay/lsp`. |
| `fetchLspFundingPolicy` / `resolveSecp256k1FundingDep` | Fetch LSP `node_info` counterparty lock & auto-accept funding limits (with JSON codec) and resolve the CKB genesis secp256k1 `dep_group` CellDep over plain JSON-RPC. |
| `createOperatorTenantRegistration({ rpcUrl, token })` | Direct registration with the operator token — devnet/testnet development without building a backend. Never ship the operator token in end-user clients. |
| `describeConfirmation(request, options?)` | Display signer-verified operation, exact amount and fee caps, peer, channel, and risk text for a user confirmation. |
| `createCkbRpcChainProvider({ rpcUrl })` | Ready-made `ChainProvider` over any trusted CKB JSON-RPC endpoint (committed-only txs, spent-input resolution, median time). |
| `parseFiberLspConfig` / `toFiberLspConfigJson` | JSON codec for `FiberLspConfig` (its `minimumShutdownFee` bigint can't live in JSON). |
| `waitForChannel` / `waitForChannelReady` / `waitForChannelClosed` / `waitForPayment` | Event+snapshot waiters with the SDK's version-reconciliation rule, failure detection, `AbortSignal` cancellation, and timeouts — the loop every app otherwise hand-rolls. |
| `openChannelAndWait` / `closeChannelAndWait` | End-to-end channel open (with `needsWallet` stepping loop guard) and cooperative close helpers built on the waiters. |
| `ckbToShannons` / `shannonsToCkb` | Strict decimal CKB ↔ shannon bigint conversion. |
| `createFiberLsp(options)` | Factory emitting a one-time experimental warning (`quiet: true` to opt out). |
| `LSP_TARGET` | Machine-readable target info (`fnn`, `sdk`, `networks`, `mainnetReady: false`). |
| `@fiber-pay/lsp/testing` | `startMockLspNode()` — in-process mock of the LSP node RPC boundary (real tenant-id derivation, Bearer auth, token expiry) for your own tests and offline demos. |

## Install

```sh
npm install @fiber-pay/lsp
```

Node.js apps require Node.js 24 or later.

## Quick start (Node.js)

```ts
import {
  connectTenant,
  createCkbRpcChainProvider,
  createFiberLsp,
  createOperatorTenantRegistration,
} from '@fiber-pay/lsp';
import { FileStorage } from '@fiber-pay/lsp/node'; // Node-only; browser apps use BrowserStorage

const lsp = createFiberLsp({
  storage: new FileStorage({
    dir: './lsp-store',
    onUnlock: () => process.env.LSP_STORAGE_PASSWORD!,
  }),
  chain: createCkbRpcChainProvider({ rpcUrl: 'https://testnet.ckb.dev' }),
  onConfirm: confirmOperation, // resolve only after explicit user approval
});

const { tenant, client } = await connectTenant(lsp, {
  fiberLsp: { rpcUrl, nodePublicKey, network }, // from your LSP operator
  registration: createOperatorTenantRegistration({ rpcUrl, token: operatorToken }),
});

console.log(await client.listChannels());
```

A complete runnable version lives in
[`examples/lsp-tenant-demo`](../../examples/lsp-tenant-demo), including an
offline mode against the mock node (`node src/main.ts journey --mock`).

## Hosted LSP in a browser

Pair `BrowserStorage` and `createHttpTenantRegistration` in your client with a
registration handler on your server. Mount the handler on your registration
route and keep the operator token in server-only environment variables.

```ts
import { createOperatorTenantRegistration } from '@fiber-pay/lsp';
import { createTenantRegistrationHandler } from '@fiber-pay/lsp/server';

export const register = createTenantRegistrationHandler({
  origin: 'https://wallet.example',
  registration: createOperatorTenantRegistration({
    rpcUrl: operatorRpcUrl,
    token: () => process.env.LSP_OPERATOR_TOKEN!,
  }),
  authorize: (request, proof) => authorizeSigner(request, proof.root_signer_pubkey),
});
```

`authorizeSigner` checks the authenticated application account, applies its
registration quota, and owns the account-to-signer binding. The LSP still
verifies the proof signature, timestamp and replay protection. The browser
gets its own tenant credential in the response.

Render `describeConfirmation(request)` in your approval UI. The SDK holds its
tenant operation lock while waiting for the callback. Read details from the
request, then resolve the callback on approval, decline, timeout or interruption.
`@fiber-pay/react/lsp` provides both `useHostedLsp` (browser session lifecycle, precomputed `confirmation.summary`, in-session `refreshCredential`) and `useHostedLspActivity` (channel/payment event + snapshot reconciliation, aggregate balances, and `canTransact` / `canCloseChannel` readiness flags).

The [Web wallet example](../../examples/lsp-web-wallet) shows production Vite
bundling and the end-to-end flow. Serve the emitted WASM asset with
`application/wasm` and preserve top-level `await`. The signer uses Web Crypto
and Web Locks, which require a secure origin. The app uses a fixed same-origin
HTTP relay for CKB reads and tenant RPC and a separate LSP signing WebSocket.

## Verification

Integration tests drive the real `fiber-lsp-sdk` (WASM signer, recovery loop,
RPC transport) against the mock node over real HTTP: registration, restart
and restore, expired-credential refresh, and wrong-password rejection — no
external infrastructure needed. Channel open / invoice / payment protocol
flows require a live fnn v0.11.0-rc1 devnet LSP node and are exercised via
the demo's real mode. Full matrix:
[docs/lsp-dogfooding.md](../../docs/lsp-dogfooding.md).

## Versioning policy

This package is versioned **independently** of the other `@fiber-pay/*`
packages: it tracks the `fiber-lsp-sdk` RC cadence, while the rest of the
toolchain targets stable fnn releases (currently v0.10.1). Expect frequent
minor bumps as upstream RCs land.

When updating `fiber-lsp-sdk`, verify that `closeChannel` checks both settled
commitment lanes and confirms the funding output is live before asking for
cooperative close approval. Rerun the [live browser wallet test](../../examples/lsp-web-wallet/README.md#reproduce-the-browser-checks)
to verify closing with an unpaid invoice and confirming the refunds on chain.

## Compatibility

- Node.js `>=24` (Node apps); modern browsers with ESM, top-level `await`,
  BigInt, Web Crypto, IndexedDB, and Web Locks
- Upstream target: fnn `v0.11.0-rc1` Hosted LSP (devnet/testnet), via
  `fiber-lsp-sdk@0.1.1`
