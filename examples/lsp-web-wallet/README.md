# Fiber Hosted Wallet

This React example opens and uses a Fiber payment channel without running a Fiber
node in the browser. It targets **fnn v0.11.0-rc1 Hosted LSP on devnet or
testnet**. The wallet uses one CKB channel at a time.

## Start locally

Use the repository's Node 26 version and pnpm. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter 'lsp-web-wallet...' build
pnpm --filter lsp-web-wallet preview --mode mock
```

Open [http://127.0.0.1:5178](http://127.0.0.1:5178), enter a wallet password of
at least eight characters, and use `local-mock-enroll` as the enrollment code.
Refresh and unlock with the same password to restore the tenant from IndexedDB.
The mock exercises the real browser signer and registration transport. Funded
channels and payments require the live mode.

For source iteration, replace `preview` with `dev`. Keep the same origin
between runs so the browser can find its IndexedDB data and the SDK can match
the saved LSP binding. If the port is in use, set `LSP_APP_ORIGIN` and
`--port` to the same loopback origin and port.

## Connect a live LSP

For a disposable offckb devnet, follow the [Node demo's devnet setup](../lsp-tenant-demo/README.md#live-run-against-a-local-offckb-devnet-verified-end-to-end).
It starts the chain and LSP and generates the signed operator credential and
public LSP configuration. For an existing testnet LSP, obtain equivalent
settings from its operator. Give the wallet backend its own trusted CKB RPC endpoint.

```sh
export LSP_CONFIG_JSON=/absolute/path/to/lsp-network.json
export CKB_RPC_URL=http://127.0.0.1:8114
export LSP_OPERATOR_TOKEN="$(cat /private/path/to/operator-token)"
export LSP_ENROLLMENT_CODE='replace-with-an-invite-code'
pnpm --filter lsp-web-wallet preview
```

The operator credential must be able to register tenants and call `node_info`.
Provide a browser-reachable signing `wsUrl` in the LSP config. A deployed HTTPS
wallet needs `wss://`. The browser offers the `fiber-rpc` and tenant bearer
subprotocols during the handshake. Keep the operator credential and any files
containing it outside the public asset directory and out of `VITE_*` variables.

1. Unlock or create a wallet with the enrollment code, then copy its funding
   address. Send devnet or testnet CKB to the address. For a default offckb
   setup, a 1,500 CKB deposit covers a 1,000 CKB contribution and change.
2. Open a channel and approve the contribution and any channel signing
   prompts. If opening pauses for the funding wallet, select **Resume funding**
   to continue the recorded operation.
3. Open a second browser profile and repeat to create a second tenant. Create
   an invoice in one wallet and pay it in the other. Keep both wallets unlocked
   while commitments are signed and while the receiver releases the preimage.
4. Close the channels once the payment has settled. A **Closed** record means
   the SDK verified the refunds on chain. Refresh and unlock to inspect
   persisted channels, invoices and payments.

The example creates a separate funding key in the browser and seals it alongside
the tenant signing key with `BrowserStorage`. A password unlocks the existing
data. Keep the browser profile and its IndexedDB data when using the example.

## Browser and server responsibilities

| Browser | Server |
| --- | --- |
| Runs WASM, stores encrypted keys in IndexedDB, verifies and signs funding and Fiber commitments | Holds the privileged operator credential and calls `lsp_register_tenant` |
| Posts a WASM-generated signed proof to `POST /api/lsp/register` | Checks origin, proof shape and enrollment authorization before forwarding |
| Uses its tenant credential for Fiber RPC and the signing WebSocket | Relays allowlisted HTTP tenant calls and independent read-only CKB RPC queries to fixed upstreams |

The example supplies a local enrollment code so you can exercise both sides
with two browser profiles. In a deployed app, provide a verified app session to
`createTenantRegistrationHandler`, bind the root signer to the authenticated
account on first registration, and check the binding on renewal. Enforce your
registration quota and request limits at the service. Serve the built UI and the
fetch handler behind the same trusted HTTPS origin.

## Confirmation and recovery

- The dialog shows funding contributions and debit caps, invoice payee and fees,
  or the close refund terms. Manual commitment reviews include the verified
  signing intent and any available balance changes.
- Decline, Escape and expiration resolve the SDK confirmation with `false`.
  **Resume connection** lets the user explicitly retry recovery. A prompt
  pending during refresh is discarded and a later request needs fresh consent.
- Once the SDK has persisted an approved operation, its recovery can reconcile
  it from IndexedDB and the node on unlock. An unfinished funding proposal can
  still need **Resume funding** with the original amount.
- The tenant SDK serializes transfers. A pending invoice or outgoing payment
  occupies that slot while the SDK reconciles it. New invoices expire after
  five minutes. An open, unpaid invoice still lets you request a cooperative
  close. The SDK checks the channel's settled commitments before asking for
  approval. A fresh enrollment code lets the server renew an expired credential
  on the next unlock.
- The signer loads via top-level `await` and fetches its emitted `.wasm` asset.
  Serve the asset with `application/wasm`. Use HTTPS or loopback for Web Crypto
  and Web Locks. IndexedDB and local keys are scoped to the browser origin.

See the [SDK integration notes](../../packages/lsp/README.md#hosted-lsp-in-a-browser)
and the [verification matrix](../../docs/lsp-dogfooding.md#browser-wallet).

## Reproduce the browser checks

```sh
pnpm --filter lsp-web-wallet exec playwright install chromium
pnpm --filter lsp-web-wallet test:browser
```

For the full live test, start the live preview with
`LSP_CONFIRMATION_TIMEOUT_MS=6000`. In the test shell, set the same
`LSP_ENROLLMENT_CODE`. The browser test uses `offckb deposit` to fund two
browser accounts and waits for each deposit to commit on the disposable devnet.

```sh
LSP_WALLET_ARTIFACTS="$PWD/.artifacts/lsp-web-wallet" \
  pnpm --filter lsp-web-wallet test:browser --live
```

Set `LSP_WALLET_TEST_ORIGIN` when using a custom preview origin, or
`LSP_BROWSER_CHANNEL=chrome` to use an installed Google Chrome.
