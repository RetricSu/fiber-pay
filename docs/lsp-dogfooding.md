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
