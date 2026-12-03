/**
 * Extract the LSP tenant config (rpcUrl, wsUrl, nodePublicKey, network) from
 * a local offckb devnet's LSP node (node 3), for LSP_CONFIG_JSON.
 * Mirrors upstream examples/server/config.ts.
 *
 * Usage:
 *   FIBER_NODE_DIR=... OPERATOR_TOKEN_FILE=... node scripts/gen-devnet-config.mjs > network.json
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import toml from '@iarna/toml';

const nodeDir =
  process.env.FIBER_NODE_DIR ??
  `${process.env.HOME}/Library/Application Support/offckb-nodejs/devnet/fiber/nodes/3`;
const token = (
  await readFile(process.env.OPERATOR_TOKEN_FILE ?? '.devnet/keys/operator-token', 'utf8')
).trim();

const node = load(await readFile(resolve(nodeDir, 'config.yml'), 'utf8'));
const spec = toml.parse(await readFile(resolve(nodeDir, node.fiber.chain), 'utf8'));

async function rpc(url, method, params = []) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

const rpcUrl = `http://${node.rpc.listening_addr}`;
const ckbRpcUrl = node.ckb.rpc_url;
const genesisHash = await rpc(ckbRpcUrl, 'get_block_hash', ['0x0']);
const status = await rpc(rpcUrl, 'lsp_get_status');
const funding = node.fiber.scripts.find((s) => s.name === 'FundingLock');
const commitment = node.fiber.scripts.find((s) => s.name === 'CommitmentLock');
if (!funding || !commitment) throw new Error('channel contracts missing');

const config = {
  rpcUrl,
  ...(node.rpc.ws_listening_addr ? { wsUrl: `ws://${node.rpc.ws_listening_addr}` } : {}),
  nodePublicKey: status.public_node_id,
  network: {
    currency: 'Fibd',
    fundingLock: funding.script,
    commitmentLock: commitment.script,
    commitmentCellDeps: funding.cell_deps.length,
    epochDurationMs: spec.params.epoch_duration_target * 1000,
    minimumShutdownFee: '0x5f5e100',
    fundingCellDeps: funding.cell_deps.map((e) => e.cell_dep),
  },
};
console.error(`ckbRpcUrl=${ckbRpcUrl} genesis=${genesisHash.slice(0, 18)}...`);
console.log(JSON.stringify(config, null, 2));
