/**
 * Devnet FundingWallet for the dogfood demo. It funds channel opens from a
 * preset offckb devnet account and delegates all plain-CKB transaction
 * verification to `@fiber-pay/lsp`'s `createPlainCkbFundingWallet`.
 *
 * DEVNET ONLY: reads private keys from the local offckb installation.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers } from '@ckb-ccc/core/advanced';
import {
  type ChainProvider,
  createCkbRpcChainProvider,
  createPlainCkbFundingWallet,
  FiberLspError,
  type FundingWallet,
  fetchLspFundingPolicy,
  type Hex,
  resolveSecp256k1FundingDep,
  SHANNONS_PER_CKB,
  type Script,
  sameScript,
} from '@fiber-pay/lsp';

const execute = promisify(execFile);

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
  /** Optional CKB chain provider; defaults to `createCkbRpcChainProvider({ rpcUrl: ckbRpcUrl })`. */
  chain?: ChainProvider;
  /** LSP node RPC URL, for node_info (auto-accept amounts, remote lock). */
  lspRpcUrl: string;
  /** Token with read("node") for node_info (the operator token works). */
  lspReadToken: string;
  /** offckb preset account index funding the channel. Default 6. */
  accountIndex?: number;
  /** Channel funding in shannons. Default: max(LSP minimum, 1000 CKB). */
  fundingAmount?: bigint;
}

export async function createDevnetWallet(options: DevnetWalletOptions): Promise<FundingWallet> {
  const accountIndex = options.accountIndex ?? 6;
  const account = (await readOffckbAccounts(false)).find((a) => a.index === accountIndex);
  if (!account) throw new FiberLspError('NOT_FOUND', `offckb account #${accountIndex} not found`);

  const policy = await fetchLspFundingPolicy({
    rpcUrl: options.lspRpcUrl,
    token: options.lspReadToken,
  });
  const fundingAmount =
    options.fundingAmount ??
    (policy.minimumFundingAmount > 1000n * SHANNONS_PER_CKB
      ? policy.minimumFundingAmount
      : 1000n * SHANNONS_PER_CKB);

  const { cellDep: defaultLockDep } = await resolveSecp256k1FundingDep({
    ckbRpcUrl: options.ckbRpcUrl,
    verifyGenesisLockType: (typeScript) =>
      JsonRpcTransformers.scriptTo(typeScript).hash() === account.lockScript.code_hash,
  });

  const chain = options.chain ?? createCkbRpcChainProvider({ rpcUrl: options.ckbRpcUrl });

  return createPlainCkbFundingWallet({
    fundingAmount,
    remoteFundingAmount: policy.remoteFundingAmount,
    minimumFundingAmount: policy.minimumFundingAmount,
    fundingLockScript: account.lockScript,
    fundingLockScriptCellDeps: [defaultLockDep],
    allowedCellDeps: [defaultLockDep],
    counterpartyLock: policy.counterpartyLock,
    chain,
    sign: async (tx) => {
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
      return { ...tx, witnesses: signed.witnesses as Hex[] };
    },
  });
}
