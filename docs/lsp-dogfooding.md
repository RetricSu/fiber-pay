# @fiber-pay/lsp dogfooding notes

How this package was validated, what the dogfood consumer exposed, and what
was fed back into the SDK design. Written while building
`examples/lsp-tenant-demo` and the integration suite — every item below was
hit in practice, not anticipated in the abstract.

## What the dogfood consumer is

- `examples/lsp-tenant-demo` — a runnable CLI covering the tenant journey:
  storage unlock → registration → session bootstrap → channel open (external
  funding) → invoices → payments → channel close → event watch, in two modes:
  - `--mock`: fully offline against `@fiber-pay/lsp/testing`'s in-process
    mock LSP node (real WASM signer, real HTTP, real storage).
  - real mode: env-configured fnn v0.11.0-rc1 LSP node — verified end to end
    against a local offckb devnet (see "Live devnet run" below).
- `packages/lsp/tests/integration.test.ts` — the same journey as an automated
  suite driving the **real `fiber-lsp-sdk`** (not a mocked SDK) against the
  mock node: register → recover → query → restart process → restore →
  expired-credential refresh → wrong-password rejection.

## Pain points found → what was built

1. **No persistent Storage for Node.js.** Upstream ships `MemoryStorage`
   (ephemeral) and `BrowserStorage` (IndexedDB). Any Node app — CLI, agent,
   backend — loses its tenant identity on restart.
   → Built `FileStorage`: single-file store, atomic commit (tmp + fsync +
   rename), CAS on `expected`, scrypt+AES-256-GCM sealed root keys with
   password unlock, cross-process `withLock` via lock directories.

2. **Lock semantics are a trap.** The SDK's client subscribes to
   `storage.onLock` and *aborts in-flight tenant operations* when notified
   with `null`. Our first `FileStorage` notified on unlock too — recovery
   aborted itself with `LOCKED` ("Tenant operation interrupted"). Upstream
   notifies **only on lock()** and never on unlock.
   → Fixed in `FileStorage`; pinned by a dedicated unit test.

3. **Tenant identity is derived, not assigned.** `finishRegistration` rejects
   any `tenant_id` that doesn't equal the SDK-computed id. The derivation
   (`blake2b-256`, personalization `ckb-default-hash`, salt
   `fiber-hosted-lsp-tenant-id/v1` over the RootSigner pubkey) is only
   discoverable in the fnn Rust source (`crates/fiber-types/src/hosted_lsp.rs`);
   the TS SDK does not export it, so any mock/test double or operator tooling
   gets it wrong by default (our mock's first guess, sha256, failed).
   → Ported the derivation (`src/testing/blake2b.ts`, ~100 lines, no deps)
   and pinned it to a vector generated from the real SDK WASM. Node's
   OpenSSL-backed crypto cannot do BLAKE2b with custom digest size +
   personalization, hence the hand-rolled implementation.
   Note: the mock does NOT cryptographically verify registration proofs or
   prevent replay — it is a transport/lifecycle test double, documented as
   such; proof verification was exercised against the real node instead.

4. **`FiberLspConfig` cannot survive JSON.** `network.minimumShutdownFee` is a
   `bigint`; operator-published configs and env files are JSON. The upstream
   example re-implements the conversion inline.
   → `parseFiberLspConfig` / `toFiberLspConfigJson` (hex-string codec).

5. **Registration glue is missing on both sides.** Production apps need an
   HTTP round-trip to their backend; devs just want to paste the operator
   token.
   → `createHttpTenantRegistration` (POST proof → your backend) and
   `createOperatorTenantRegistration` (direct `lsp_register_tenant` with the
   operator token — dev/testnet only, documented as such).

6. **Session bootstrap is copy-paste folklore.** Every consumer re-implements
   "list tenants → match by LSP binding → setup or refresh → createClient".
   → `connectTenant(lsp, { fiberLsp, registration, tenantId? })`, which also
   refreshes expired credentials in place (covered by an integration test
   that issues 1 ms-lived tokens).

7. **CKB `ChainProvider` is required for receiving but non-trivial.** Four
   methods with subtle semantics (committed-only transactions; input cells
   resolved through the *creating* transaction when spent; median time from
   `get_blockchain_info`).
   → `createCkbRpcChainProvider({ rpcUrl })` over any trusted CKB JSON-RPC.

8. **bigint everywhere in outputs.** Amounts/fees are `bigint`; naive
   `JSON.stringify` throws. The demo needed a replacer on day one.
   → Demo carries the pattern; `FileStorage` round-trips bigint natively.

9. **Node-only code in the main entry breaks browser bundlers** *(found in
   review)*. Exporting `FileStorage` from the main entry made every browser
   bundle resolve `node:crypto`/`node:fs`.
   → `FileStorage` moved to the `@fiber-pay/lsp/node` subpath; the build now
   runs a browser-entry guard (`scripts/check-browser-entry.mjs`) that walks
   the dist import graph and fails on any `node:` specifier.

10. **Real CKB RPC shapes differ from the naive model** *(found in review,
    verified against the node API)*. `get_transaction` attaches a view-level
    `hash` field to the tx view — returning it verbatim leaks a field the
    SDK's structural verification must never see. `get_live_cell` omits
    `data.content` unless called with `with_data=true` — our first version
    passed `false` and would have verified against missing data. The original
    mocks had "smoothed over" both differences, so the unit tests were green
    while the real path was broken.
    → Provider strips the tx to exactly the `Transaction` fields and requests
    `with_data=true`; the test fake now mirrors the real node shapes (view
    hash present, content gated on the flag) so the regression cannot return.

11. **Persistent storage needs real durability and cross-process write
    serialization** *(found in review)*. The first `FileStorage` documented
    fsync without doing it, and its commit read-modify-write was only
    serialized in-process — two processes could silently lose each other's
    commits.
    → `writeStore` now fsyncs the temp file and (best-effort) the directory
    after rename; `commit` runs its read-modify-write under the
    cross-process `store-commit` lock.

12. **Waiting is the app's job — badly.** Channel opens and payments are
    asynchronous: the SDK emits events and exposes snapshots, but every app
    must hand-roll "subscribe before snapshot, keep the higher `version`,
    detect failure, time out". Getting the ordering wrong loses transitions.
    → `waitForChannel` / `waitForChannelReady` / `waitForPayment`, encoding
    exactly that protocol (covered by unit tests including stale-version and
    failure paths).

13. **Amount UX: everything is bigint shannons.** Users think in CKB;
    invoices, fees, and balances are shannon bigints. Every demo command
    needed conversion on day one.
    → `ckbToShannons` / `shannonsToCkb` with strict decimal parsing.

14. **`FundingWallet` is the single biggest integration lift.** Even porting
    the upstream devnet wallet (funding terms, full funding-tx verification,
    default-lock signing restricted to the account's inputs) is ~250 lines
    against raw CKB RPC + ccc. The SDK documents the interface but offers no
    scaffolding.
    → The demo ships a complete, commented `createDevnetWallet`; a
    production-grade ccc-backed wallet is a candidate future export.

15. **Operator config discovery is undocumented.** `FiberLspConfig.network`
    (contract scripts, cell deps, epoch duration, shutdown fee) plus the node
    pubkey and ws address must be assembled from the node's config file,
    chain spec, and `node_info`/`lsp_get_status` RPCs — we reconstructed the
    logic from upstream's example server.
    → `scripts/gen-devnet-config.mjs` in the demo; a candidate future
    operator-side helper.

16. **Receiving requires liveness.** The receiver's client releases the
    preimage (with chain median time), so `receive` must keep the process
    alive until settlement — non-obvious until the first unpaid invoice
    sits there. Documented in the demo; a "receive in background" pattern
    (persistent client process) is the intended production shape.

## Live devnet run (2026-12-03)

The full loop was executed against a local offckb devnet with three
fnn v0.11.0-rc1 (7a61b74) nodes, node 3 running the hosted LSP service:

- two tenants registered through the real `lsp_register_tenant` (biscuit
  operator token, WASM signer proofs);
- two channels opened via `open_channel_with_external_funding` (1000 CKB
  wallet + 1000 CKB LSP inbound each), commitment signing over the
  WebSocket signing subscription, funding transactions signed by the demo
  wallet and confirmed on chain, `ready === true`;
- a 5 CKB invoice created by tenant B and paid by tenant A across the LSP:
  payer `Success` (fee 0.025 CKB), receiver `Paid`, both `complete`;
- tenant A restored from `FileStorage` on a fresh process for the payment
  (`restored, credential available`);
- cooperative close of tenant A's channel: `ShuttingDown` → `Closed` with
  both refunds verified on chain (`closed: true`).

Setup and exact commands: `examples/lsp-tenant-demo/README.md`.

### Auditable artifacts from that run

- fnn build: `Fiber v0.11.0-rc1 (7a61b74 2026-11-28)` (official release
  binary, aarch64-darwin-portable)
- LSP node pubkey: `02e9e9bd7f0f04683f4f8a1f5411239c2917bf19fef42ea8d382d26b6627d074bb`
- operator view (`lsp_list_tenants`, still queryable while the devnet runs):
  `registered_tenants: 0x2`, `active_tenants: 0x2`
- tenant A: `17a2a7a61f9a875cab15b8eb1d8c2225b14e2e917634b00005ebe3e9cd5f6597`
  (root signer `02541d86…247f04`)
  - channel `0xf5722c283b6392bf86765d07db919505fd74796bba1444297046a7aad1ba3a28`,
    channel outpoint `0x0040f643f5a8c6e42851b4d597b8638a41dd69f9373c936f2ef925a8f192f89600000000`,
    final state `Closed`, `closed: true` (both refunds verified on chain)
- tenant B: `d88ae85df004b5ced3f81e0d84e4244570451af67950b893af99986513f81da1`
  (root signer `0256cb58…478089`), channel
  `0x70ec59fb953ea7450f98a942954bf15faccd47584b9f98451af65d813cb037c9`
- payment: hash `0x71ad36f983719e5e244a9c96633606918fb1aa7fa189b18649a4d8ed80287380`,
  5 CKB (`0x1dcd6500` shannons), fee `0x2625a0` (0.025 CKB), payer `Success`,
  receiver `Paid`, both `complete: true`
- the demo tenant stores (`.lsp-demo-store*/store.json`) retain the full
  signed channel/payment records for inspection

## Verification matrix

| Flow | Where verified | Needs external infra? |
| --- | --- | --- |
| Storage: atomic commit, CAS, bigint, root-key sealing, cross-process lock | unit tests | no |
| Storage: concurrent commits from two OS processes (child-process CAS counter) | unit test spawning a real child process | no |
| Browser entry stays free of Node builtins | build-time guard script | no |
| Registration flow: proof generation (WASM signer), tenant-id derivation, credential issuance | integration tests, mock node (proof NOT cryptographically verified by the mock) | no |
| Registration proof cryptographically verified by the node | live devnet run (`lsp_register_tenant` on real fnn) | yes — done locally |
| Session bootstrap, restart/restore, credential refresh, wrong password | integration tests | no |
| Recovery loop + `list_channels`/`list_payments` over HTTP with Bearer auth | integration tests, mock node | no |
| Demo CLI (`journey --mock`) | runnable offline | no |
| Channel open (external funding), invoices, payments, close | **live devnet run** (see below) + demo real mode | yes — done locally with offckb + fnn v0.11.0-rc1 |
| WebSocket signing subscription | **live devnet run** (commitment signing during channel open) | yes — done locally |

The payment-loop rows were verified on a live local devnet (below). What
remains unexercised: UDT channels, keysend, multi-channel concurrency, and
operator-side testnet/mainnet deployments.

## Browser wallet

[`examples/lsp-web-wallet`](../examples/lsp-web-wallet) exercises the same tenant
protocol from a built React application with a registration service and a
browser-owned CKB funding account. The [example guide](../examples/lsp-web-wallet/README.md)
covers mock startup and a live offckb or operator deployment.

The browser work exposed three SDK integration gaps:

- Browser registration needs a matching server boundary. The
  `@fiber-pay/lsp/server` handler checks the expected origin, caps proof size,
  validates shape, calls the application authorization policy, and redacts
  upstream errors. It forwards the unmodified proof for fnn to verify.
- An approval prompt needs the SDK's **actual** limits. `describeConfirmation`
  converts shannons with bigint precision and labels routing fees as caps.
  Commitment reviews without an asset identity use base units by default.
- The SDK pauses recovery on a decline, and its transport timeout does not
  bound an approval callback. `useHostedLsp` owns prompt deadlines, client
  disposal, and explicit recovery after a decline. IndexedDB persists the
  signer and approved operation checkpoints. The hook clears a pending
  approval on lock or page exit. The app reconciles local channel and payment
  events and snapshots by operation ID and version.

Vite preserves the upstream signer's `import.meta.url` WASM asset and top-level
`await`. The upstream version has a dynamic `node:fs/promises` fallback for
`file:` URLs, which Vite externalizes. The browser tests require the signer
WASM to load successfully as an HTTP asset and run without browser errors. The signer
WebSocket uses a tenant credential in the subprotocol header. The SDK's
connected state also covers HTTP reconciliation. When HTTP recovery finishes
before the signing socket reconnects, the React hook keeps the recovered client
available during the background socket handshake. The live browser test waits
for fnn to acknowledge a new signing subscription after a forced disconnect.

### Upstream feedback for outgoing payments

`fiber-lsp-sdk@0.1.1` can leave a payment pending indefinitely if the local
record says it was sent and fnn never received it. In this case `get_payment`
keeps returning not found, and the wallet has no self-service recovery.
It preserves the record and blocks new transfers and cooperative close
while the outcome remains unresolved.

**Requested API:** provide a public way to finalize or safely abandon an
outgoing payment by its original payment hash or operation ID. The SDK
should verify the authorization has expired and both commitment histories
contain no unresolved TLC for the payment before clearing the authorization
and persisting a terminal state. A missing `get_payment` result alone
leaves the outcome unknown.

### Browser verification matrix

| Path | Verification |
| --- | --- |
| Signer WASM, registration service, wrong enrollment code and wrong wallet password | Chromium against the built wallet, with mock and real fnn |
| IndexedDB restore on refresh | Same tenant after unlock in Chromium. Live mode also restores the separate funding address and local records. |
| WebSocket signing reconnect | Chromium closes the socket and observes a new `channel_signing` subscription against fnn. |
| Confirmation decline, expiry, and reload before approval | Chromium checks that the three paths send zero opening RPCs. |
| Hook confirmation and connection state | React unit tests exercise decline, timeout, stale approval, wall-clock expiry, lock interruption, and the HTTP recovery/WebSocket state transition. |
| Payment accepted by fnn with its response withheld from the browser SDK | Chromium reloads the payer, restores the same payment hash on both tenants, and asserts a single `send_payment` across WebSocket and HTTP. |
| Unpaid incoming invoice | Chromium checks the five-minute expiry sent to fnn, the SDK's single transfer slot, and cooperative close with the invoice open. |
| External funding, invoice, payment, cooperative refunds | Live browser journey in `examples/lsp-web-wallet/e2e/browser.mjs --live`. Both wallets use local CKB keys and an independent CKB RPC for verification. |
| Browser package boundary | Package build guard plus a production browser run with an HTTP WASM load and zero browser runtime errors. |
| Responsive layout | Chromium checks viewport widths 320, 375, 414 and 768 px. |
| Public testnet, UDT, and mainnet | Scope of the recorded run is local offckb devnet with plain CKB. |

### Live browser record (2026-12-04)

Chrome 158 on macOS ran the production Vite bundle against the offckb
chain and fnn v0.11.0-rc1 at commit `7a61b74`. Two browser tenants each
opened a channel with 1,000 CKB from the browser wallet and 1,000 CKB from
the LSP. The receiver restored its unpaid invoice after a reload. A 5 CKB
payment then finished as `Success` and `Paid`, with a 0.025 CKB routing fee.
Both wallets verified cooperative refunds on chain. The paying wallet
restored its channel and payment history on the next unlock.

| Evidence | Devnet identifier |
| --- | --- |
| Payment hash | `0x5653c8da90da412055bbf51941850a6de509423d10885b04ac28599650ae33a4` |
| Payer cooperative close transaction | `0xa140bc37a839753d7ef14fe49cc8dc6bf17abc8bcef047ae3f46c9cf454e3a22` |
| Receiver cooperative close transaction | `0x2eed4d33afdf01f658be1568405fefe3122d178ad76e186abb610d8aabab7437` |

In the fault-injected run, fnn accepted payment
`0x8eb076b43111e664b1f3a1a9ac9006f12d5937998896447057687604c5b4fae8`.
Chromium withheld that reply from the SDK and reloaded the payer. Both wallets
reconciled the same payment to `Success` and `Paid`. The browser recorded one
`send_payment` across both transports.

The five-minute invoice run verified the receiver's cooperative close with an
open unpaid invoice. The close transaction was
`0x54b024553fee1e15ab87d0c9a73850126e2a94783d481a442a0f17824098fdf4`.

Set `LSP_WALLET_ARTIFACTS` when running the Playwright script to capture the
funding and payment approvals and the restored desktop and mobile wallet.

## Round 3: Productizing example glue back into the SDK

Auditing `examples/lsp-tenant-demo` and `examples/lsp-web-wallet` showed that
most of the security-critical application code (plain-CKB funding verification,
tenant & CKB JSON-RPC proxies, and React activity/readiness state machines)
still lived in example files rather than the published packages. That glue has
now been promoted into `@fiber-pay/lsp`, `@fiber-pay/lsp/ccc`,
`@fiber-pay/lsp/server`, and `@fiber-pay/react/lsp`, and both examples have
been refactored onto the new APIs:

- **Funding wallet primitives (`@fiber-pay/lsp` & `@fiber-pay/lsp/ccc`)**:
  `createPlainCkbFundingWallet`, `verifyPlainCkbFundingTransaction`,
  `buildPlainCkbFundingTerms`, `fetchLspFundingPolicy` (with JSON codec), and
  `resolveSecp256k1FundingDep` decouple UTXO/terms/fee/owner verification and
  single-use approval binding from `@ckb-ccc/core`; the optional
  `@fiber-pay/lsp/ccc` subpath adds `createCccPlainCkbFundingWallet` (JoyID /
  Passkey / OmniLock / CCC signers with automatic `counterpartyCellDeps`),
  `createCccStorageFundingAccount`, `createCccSecp256k1FundingWallet`,
  `signCccSecp256k1FundingTransaction`, and `resolveCccSecp256k1FundingDep`,
  shrinking `examples/lsp-web-wallet/src/funding-wallet.ts` from 209 lines to
  16 lines while sharing one audited verification and signing path.
- **Complete browser backend kit (`@fiber-pay/lsp/server`)**: added
  `createLspRpcProxyHandler` (12-method tenant allowlist + constant-time
  operator-token passthrough block + 5xx redaction) and
  `createCkbRpcProxyHandler` (4-method read-only allowlist + server-side header
  injection + non-2xx redaction), plus multi-origin, custom rejection status,
  and `onError` hooks on `createTenantRegistrationHandler`.
- **React activity & session ergonomics (`@fiber-pay/react/lsp`)**: added
  `useHostedLspActivity` (sequential `listChannels()` → `listPayments()` sync,
  version-ordered event reconciliation, `readyChannel` / `openingChannel` /
  `closingChannel`, balances, `canTransact`, `canCloseChannel`) and upgraded
  `useHostedLsp` with precomputed `confirmation.summary`, `tenantId` passthrough,
  in-session `refreshCredential`, and stable callback identities.
- **Core reliability fixes (`@fiber-pay/lsp`)**: fixed `waitForChannel` /
  `waitForPayment` ignoring inline `timeoutMs`, added `AbortSignal`,
  `waitForChannelClosed`, `openChannelAndWait`, `closeChannelAndWait`,
  structured `FiberLspError` codes and `close()` / `Symbol.asyncDispose` on
  `connectTenant`, server error detail extraction in
  `createHttpTenantRegistration`, front-loaded `parseFiberLspConfig` validation,
  `FileStorage` unlock deduplication / key zeroization / ownerless lock
  recovery, and expanded `startMockLspNode` (`node_info`, `lsp_get_status`,
  `revokeTokens`, custom `handlers`).
