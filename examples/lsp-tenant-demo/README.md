# lsp-tenant-demo

Dogfood CLI for [`@fiber-pay/lsp`](../../packages/lsp): the full tenant-side
journey against Fiber Hosted LSP (fnn v0.11.0-rc1, devnet/testnet) —
registration, channel open via external funding, invoices, payments, channel
close, and event watching.

Requires Node.js >= 24.

## Commands

| Command | What it does |
| --- | --- |
| `status` | List stored tenants and credential status |
| `register` | Register (or refresh/restore) the tenant |
| `channels` / `payments` | Query hosted channels / local payment records |
| `watch` | Subscribe to all client events for `WATCH_SECONDS` (default 10) |
| `journey` | register → channels → payments → watch in one process |
| `open-channel [ckb]` | Open a channel via external funding (devnet wallet) and wait for readiness |
| `receive <ckb>` | Create an invoice on a ready channel and wait for settlement |
| `pay <invoice>` | Pay an invoice from a ready channel and wait for completion |
| `close <channelId>` | Request close and wait until refunds are verified on chain |

## Offline run (mock LSP node)

```sh
pnpm -F @fiber-pay/lsp build
cd examples/lsp-tenant-demo
WATCH_SECONDS=3 pnpm demo:mock        # journey --mock
```

Fully offline: real WASM signer, real HTTP, real FileStorage against the
bundled in-process mock node. Channel/payment protocol flows need a real node
(below).

## Live run against a local offckb devnet (verified end to end)

One-time environment setup (fnn v0.11.0-rc1 + CKB devnet + 3 fiber nodes,
node 3 as the LSP):

```sh
# prerequisites: offckb, biscuit-cli 0.6 (cargo install biscuit-cli --version 0.6.0 --locked)
# download fnn v0.11.0-rc1 for your platform from the fiber GitHub releases
offckb node --daemon
offckb fiber init --nodes 3 --binary-path /path/to/fnn
# enable the lsp service on node 3 (adds 'lsp' service, biscuit keys, ws addr):
FIBER_NODE_DIR="$HOME/Library/Application Support/offckb-nodejs/devnet/fiber/nodes/3" \
  node /path/to/fiber-lsp-sdk-ts/examples/devnet/configure.ts   # from the upstream repo clone
mkdir -p .devnet/keys
printf '%s\n' 'read("node"); read("lsp"); write("lsp");' | \
  biscuit generate --private-key-file "$FIBER_NODE_DIR/biscuit/private.key" - \
  > .devnet/keys/operator-token
offckb fiber start --daemon
```

Generate the tenant config and export the environment:

```sh
OPERATOR_TOKEN_FILE=.devnet/keys/operator-token \
  node scripts/gen-devnet-config.mjs > /tmp/lsp-devnet-network.json

export LSP_CONFIG_JSON=/tmp/lsp-devnet-network.json
export LSP_OPERATOR_TOKEN=$(cat .devnet/keys/operator-token)
export CKB_RPC_URL=http://127.0.0.1:8114
export LSP_STORAGE_PASSWORD=devnet-demo
```

Run the loop (two terminals / two tenants):

```sh
# tenant A: register + open a channel (funded by offckb account #6)
LSP_STORAGE_DIR=./.lsp-demo-store pnpm start open-channel

# tenant B: second channel (account #7)
LSP_STORAGE_DIR=./.lsp-demo-store-b LSP_WALLET_ACCOUNT_INDEX=7 pnpm start open-channel

# tenant B receives 5 CKB (keep the process running: it releases the preimage)
LSP_STORAGE_DIR=./.lsp-demo-store-b pnpm start receive 5

# tenant A pays the printed invoice
LSP_STORAGE_DIR=./.lsp-demo-store pnpm start pay fibd1...

# close tenant A's channel; refunds are verified on chain
LSP_STORAGE_DIR=./.lsp-demo-store pnpm start close 0x<channelId>
```

Verified on 2026-12-03 against fnn v0.11.0-rc1 (7a61b74): two channels opened
via external funding (1000 CKB + 1000 CKB LSP inbound), a 5 CKB invoice paid
across the LSP with status `Success`/`Paid` (fee 0.025 CKB), session restore
from `FileStorage` across process restarts, and a cooperative close with both
refunds verified (`closed: true`). Commitment signing during channel open ran
over the WebSocket signing subscription (`wsUrl`).

Stop the environment with `offckb fiber stop && offckb node stop`.

## Real testnet / operator run

Set `LSP_CONFIG_JSON` to the operator-published config (or the individual
`LSP_RPC_URL` / `LSP_NODE_PUBKEY` / `LSP_NETWORK_JSON` vars),
`CKB_RPC_URL` to a CKB node you trust, and either `LSP_OPERATOR_TOKEN`
(dev) or `LSP_REGISTRATION_URL` (production backend via
`createHttpTenantRegistration`). The bundled `createDevnetWallet` is
offckb-only; production wallets implement `FundingWallet` with a real signer.
