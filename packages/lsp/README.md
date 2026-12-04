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
| `createOperatorTenantRegistration({ rpcUrl, token })` | Direct registration with the operator token — devnet/testnet development without building a backend. Never ship the operator token in end-user clients. |
| `createCkbRpcChainProvider({ rpcUrl })` | Ready-made `ChainProvider` over any trusted CKB JSON-RPC endpoint (committed-only txs, spent-input resolution, median time). |
| `parseFiberLspConfig` / `toFiberLspConfigJson` | JSON codec for `FiberLspConfig` (its `minimumShutdownFee` bigint can't live in JSON). |
| `waitForChannel` / `waitForChannelReady` / `waitForPayment` | Event+snapshot waiters with the SDK's version-reconciliation rule, failure detection, and timeouts — the loop every app otherwise hand-rolls. |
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
  onConfirm: confirmOperation, // ask the user; this demo auto-approves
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
For browser apps use `BrowserStorage` instead of `FileStorage` and
`createHttpTenantRegistration` against your backend; serve the SDK's
`dist/wasm/` assets with the `application/wasm` MIME type.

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

## Compatibility

- Node.js `>=24` (Node apps); modern browsers with ESM, top-level `await`,
  BigInt, Web Crypto, IndexedDB, and Web Locks
- Upstream target: fnn `v0.11.0-rc1` Hosted LSP (devnet/testnet), via
  `fiber-lsp-sdk@0.1.1`
