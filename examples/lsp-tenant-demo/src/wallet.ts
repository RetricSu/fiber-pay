/**
 * Devnet FundingWallet for the dogfood demo — a direct port of the upstream
 * example's server-side wallet (examples/server/wallet.ts), collapsed into a
 * single class. It funds channel opens from a preset offckb devnet account
 * and signs only that account's inputs.
 *
 * DEVNET ONLY: reads private keys from the local offckb installation.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers } from '@ckb-ccc/core/advanced';
import type {
  CellDep,
  FundingTerms,
  FundingWallet,
  Hex,
  NetworkConfig,
  OutPoint,
  Script,
  Transaction,
} from '@fiber-pay/lsp';
import { FiberLspError } from '@fiber-pay/lsp';

const execute = promisify(execFile);
const CKB = 100_000_000n;

const hex = (value: number | bigint): Hex => `0x${BigInt(value).toString(16)}`;
const sameScript = (a: Script | null | undefined, b: Script | null | undefined): boolean =>
  a?.code_hash === b?.code_hash && a?.hash_type === b?.hash_type && a?.args === b?.args;

async function rpc<T>(url: string, method: string, params: unknown[], token?: string): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
  });
  const body = (await response.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new FiberLspError('RPC', `${method}: ${body.error.message}`);
  return body.result as T;
}

interface OffckbAccount {
  index: number;
  address: string;
  lockScript: Script;
  privateKey?: Hex;
}

async function readOffckbAccounts(privateKeys: boolean): Promise<OffckbAccount[]> {
  let stdout: string;
  try {
    ({ stdout } = await execute(
      process.env.OFFCKB_BINARY ?? 'offckb',
      ['--json', 'accounts', privateKeys ? '--show-private-keys' : '--hide-private-keys'],
      { maxBuffer: 2 * 1024 * 1024, timeout: 15_000 },
    ));
  } catch {
    throw new FiberLspError('NETWORK', 'Cannot read preset offckb accounts');
  }
  const result = stdout
    .trim()
    .split('\n')
    .map(
      (line) =>
        JSON.parse(line) as {
          command?: string;
          ok?: boolean;
          forked?: boolean;
          context?: string;
          accounts?: unknown[];
        },
    )
    .find((row) => row.command === 'accounts');
  // Never sign against a forked or non-devnet environment.
  if (
    !result?.ok ||
    result.forked ||
    result.context !== 'DEVNET' ||
    !Array.isArray(result.accounts)
  ) {
    throw new FiberLspError(
      'NETWORK',
      'offckb accounts must come from the native (non-forked) offckb DEVNET',
    );
  }
  return (
    result.accounts as {
      index: number;
      address: string;
      privkey?: Hex;
      lockScript: { codeHash: Hex; hashType: Script['hash_type']; args: Hex };
    }[]
  ).map((account) => ({
    index: account.index,
    address: account.address,
    lockScript: {
      code_hash: account.lockScript.codeHash,
      hash_type: account.lockScript.hashType,
      args: account.lockScript.args,
    },
    ...(account.privkey ? { privateKey: account.privkey } : {}),
  }));
}

export interface DevnetWalletOptions {
  ckbRpcUrl: string;
  /** LSP node RPC URL, for node_info (auto-accept amounts, remote lock). */
  lspRpcUrl: string;
  /** Token with read("node") for node_info (the operator token works). */
  lspReadToken: string;
  /** offckb preset account index funding the channel. Default 6. */
  accountIndex?: number;
  /** Channel funding in shannons. Default: the LSP minimum (>= 1000 CKB). */
  fundingAmount?: bigint;
}

interface NodeInfo {
  default_funding_lock_script: Script;
  auto_accept_channel_ckb_funding_amount: Hex;
  open_channel_auto_accept_min_ckb_funding_amount: Hex;
}

export async function createDevnetWallet(options: DevnetWalletOptions): Promise<FundingWallet> {
  const accountIndex = options.accountIndex ?? 6;
  const found = (await readOffckbAccounts(false)).find((a) => a.index === accountIndex);
  if (!found) throw new FiberLspError('NOT_FOUND', `offckb account #${accountIndex} not found`);
  const account = found;

  const info = await rpc<NodeInfo>(options.lspRpcUrl, 'node_info', [], options.lspReadToken);
  const remoteLock = info.default_funding_lock_script;
  const remoteFundingAmount = BigInt(info.auto_accept_channel_ckb_funding_amount);
  const minimum = BigInt(info.open_channel_auto_accept_min_ckb_funding_amount);
  const fundingAmount = options.fundingAmount ?? (minimum > 1000n * CKB ? minimum : 1000n * CKB);
  if (fundingAmount < minimum) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      `funding below the LSP auto-accept minimum (${minimum} shannons)`,
    );
  }
  if (fundingAmount + remoteFundingAmount > 0xffffffffffffffffn) {
    throw new FiberLspError('INVALID_ARGUMENT', 'funding amount is out of u64 range');
  }

  // The devnet genesis carries the default-lock dep group the wallet signs with.
  const genesis = await rpc<{ transactions: (Transaction & { hash: Hex })[] }>(
    options.ckbRpcUrl,
    'get_block_by_number',
    ['0x0'],
  );
  const lockType = genesis.transactions[0]?.outputs[1]?.type;
  if (!lockType || JsonRpcTransformers.scriptTo(lockType).hash() !== account.lockScript.code_hash) {
    throw new FiberLspError('VERIFICATION', 'devnet genesis lacks the expected default lock');
  }
  const depGroupTx = genesis.transactions[1];
  if (!depGroupTx) {
    throw new FiberLspError('VERIFICATION', 'devnet genesis lacks the default-lock dep group tx');
  }
  const defaultLockDep: CellDep = {
    out_point: { tx_hash: depGroupTx.hash, index: hex(0) },
    dep_type: 'dep_group',
  };

  function terms(): FundingTerms {
    return {
      fundingAmount,
      remoteFundingAmount,
      fundingLockScript: account.lockScript,
      shutdownScript: account.lockScript,
      fundingLockScriptCellDeps: [defaultLockDep],
      commitmentDelayEpoch: 1099511627777n, // EpochNumberWithFraction(1, 0, 1)
      commitmentFeeRate: 1000n,
      fundingFeeRate: 1000n,
      closeFeeRate: 1000n,
      maxFundingFee: CKB,
      maxWalletDebit: fundingAmount + CKB,
    };
  }

  async function verify(
    tx: Transaction,
    t: FundingTerms,
    network: NetworkConfig,
  ): Promise<OutPoint[]> {
    // Re-verify the complete terms against this wallet's own expectations —
    // the terms object crossed the SDK/LSP boundary and must not be trusted.
    const expected = terms();
    const scalarKeys = [
      'fundingAmount',
      'remoteFundingAmount',
      'commitmentDelayEpoch',
      'commitmentFeeRate',
      'fundingFeeRate',
      'closeFeeRate',
      'maxFundingFee',
      'maxWalletDebit',
    ] as const;
    for (const key of scalarKeys) {
      if (BigInt(t[key] ?? -1n) !== expected[key]) {
        throw new FiberLspError('VERIFICATION', `Wallet funding terms do not match: ${key}`);
      }
    }
    if (
      !sameScript(t.fundingLockScript, expected.fundingLockScript) ||
      !sameScript(t.shutdownScript, expected.shutdownScript) ||
      JSON.stringify(t.fundingLockScriptCellDeps) !==
        JSON.stringify(expected.fundingLockScriptCellDeps)
    ) {
      throw new FiberLspError('VERIFICATION', 'Wallet funding scripts or cell deps do not match');
    }
    if (
      t.udtTypeScript ||
      tx.version !== '0x0' ||
      tx.header_deps.length ||
      !tx.inputs.length ||
      !tx.outputs.length ||
      tx.outputs.length !== tx.outputs_data.length
    ) {
      throw new FiberLspError('VERIFICATION', 'Invalid CKB funding transaction');
    }
    // The funding tx must use exactly the default-lock dep group and nothing else.
    if (
      tx.cell_deps.length !== 1 ||
      JSON.stringify(tx.cell_deps[0]) !== JSON.stringify(defaultLockDep)
    ) {
      throw new FiberLspError('VERIFICATION', 'Funding transaction uses unknown dependencies');
    }
    const seen = new Set<string>();
    let total = 0n;
    let local = 0n;
    let remote = 0n;
    for (const input of tx.inputs) {
      const key = `${input.previous_output.tx_hash}:${BigInt(input.previous_output.index)}`;
      if (seen.has(key) || BigInt(input.since) !== 0n) {
        throw new FiberLspError('VERIFICATION', 'Duplicate or restricted funding input');
      }
      seen.add(key);
      const cell = await rpc<{
        status: string;
        cell?: {
          output: { lock: Script; type?: Script | null; capacity: Hex };
          data: { content: Hex };
        } | null;
      }>(options.ckbRpcUrl, 'get_live_cell', [input.previous_output, true]);
      if (
        cell.status !== 'live' ||
        !cell.cell ||
        cell.cell.output.type ||
        cell.cell.data.content !== '0x'
      ) {
        throw new FiberLspError('VERIFICATION', 'Funding input is not an available plain CKB Cell');
      }
      const { output } = cell.cell;
      const capacity = BigInt(output.capacity);
      total += capacity;
      if (sameScript(output.lock, account.lockScript)) local += capacity;
      else if (sameScript(output.lock, remoteLock)) remote += capacity;
      else throw new FiberLspError('VERIFICATION', 'Funding input belongs to neither user nor LSP');
    }
    const funding = tx.outputs[0];
    if (!funding) {
      throw new FiberLspError('VERIFICATION', 'Funding transaction has no funding output');
    }
    const trusted = network.fundingLock;
    if (
      funding.lock.code_hash !== trusted.code_hash ||
      funding.lock.hash_type !== trusted.hash_type ||
      !/^0x[0-9a-f]{40}$/.test(funding.lock.args) ||
      BigInt(funding.capacity) !== t.fundingAmount + t.remoteFundingAmount
    ) {
      throw new FiberLspError(
        'VERIFICATION',
        'Channel contract or total funding amount does not match',
      );
    }
    let outputs = 0n;
    for (let index = 0; index < tx.outputs.length; index++) {
      const output = tx.outputs[index];
      if (!output || output.type || tx.outputs_data[index] !== '0x') {
        throw new FiberLspError('VERIFICATION', 'Unsupported funding asset');
      }
      const capacity = BigInt(output.capacity);
      outputs += capacity;
      if (!index) continue;
      if (sameScript(output.lock, account.lockScript)) local -= capacity;
      else if (sameScript(output.lock, remoteLock)) remote -= capacity;
      else throw new FiberLspError('VERIFICATION', 'Change belongs to neither user nor LSP');
    }
    if (
      total < outputs ||
      total - outputs > CKB ||
      local < t.fundingAmount ||
      local > t.maxWalletDebit ||
      remote < t.remoteFundingAmount
    ) {
      throw new FiberLspError(
        'VERIFICATION',
        'Wallet debit, LSP funding, or fees do not meet the agreed terms',
      );
    }
    return tx.inputs.map((input) => input.previous_output);
  }

  // The SDK always calls getFundingTerms(network) before signing, so the
  // signing path can rely on the captured network config.
  let networkRef: NetworkConfig | undefined;

  return {
    getFundingTerms: (network: NetworkConfig) => {
      networkRef = network;
      return Promise.resolve(terms());
    },

    verifyFunding: (tx, t, network) => verify(tx, t, network),

    async signFundingTransaction(tx): Promise<Transaction> {
      const t = terms();
      if (!networkRef) {
        throw new FiberLspError('NOT_READY', 'getFundingTerms must run before signing');
      }
      await verify(tx, t, networkRef);
      const withKey = (await readOffckbAccounts(true)).find((a) => a.index === accountIndex);
      if (!withKey?.privateKey || !sameScript(withKey.lockScript, account.lockScript)) {
        throw new FiberLspError('AUTH', 'offckb wallet binding has changed');
      }
      const client = new ccc.ClientPublicTestnet({ url: options.ckbRpcUrl, fallbacks: [] });
      const lock = JsonRpcTransformers.scriptTo(account.lockScript);
      // Restrict signing to this exact default-lock group; no ACP lookup or
      // public-network fallback.
      class LocalSigner extends ccc.SignerCkbPrivateKey {
        override getRelatedScripts() {
          return Promise.resolve([{ script: lock, cellDeps: [] }]);
        }
      }
      const signer = new LocalSigner(client, withKey.privateKey);
      if (ccc.hashCkb(signer.publicKey).slice(0, 42) !== account.lockScript.args) {
        throw new FiberLspError('AUTH', 'offckb private key does not match the linked address');
      }
      const cccTx = JsonRpcTransformers.transactionTo({
        ...tx,
        outputs: tx.outputs.map((output) => ({ ...output, type: output.type ?? undefined })),
      });
      await cccTx.prepareSighashAllWitness(lock, 65, client);
      const signed = await signer.signOnlyTransaction(cccTx);
      return { ...tx, witnesses: signed.witnesses };
    },
  };
}
