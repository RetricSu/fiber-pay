/**
 * Optional `@ckb-ccc/core` adapter for `@fiber-pay/lsp`.
 *
 * Kept under the `@fiber-pay/lsp/ccc` subpath with `@ckb-ccc/core` as an
 * optional peer dependency so non-CCC apps never pull CCC into their bundles.
 */
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers } from '@ckb-ccc/core/advanced';
import type {
  CellDep,
  ChainProvider,
  FundingWallet,
  Hex,
  Script,
  Storage,
  Transaction,
} from 'fiber-lsp-sdk';
import { FiberLspError } from 'fiber-lsp-sdk';
import {
  createPlainCkbFundingWallet,
  type LspFundingPolicy,
  type LspFundingPolicyJson,
  type PlainCkbFundingTermsOptions,
  parseLspFundingPolicy,
  type ResolvedSecp256k1FundingDep,
  type ResolveSecp256k1FundingDepOptions,
  resolveSecp256k1FundingDep,
} from '../funding.js';

/**
 * Default 32-byte storage root-key slot used by `createCccStorageFundingAccount`.
 * Distinct from Fiber tenant root keys while satisfying `Storage.getRootKey`'s
 * 64-hex-character identifier format.
 */
export const DEFAULT_CCC_FUNDING_KEY_ID =
  '0402e0f7f47af08c84f15beac489d8e6cf0f97ff71ecd50da9139c467f78624c';

const KEY_ID_REGEX = /^[0-9a-f]{64}$/;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;

type PolicyInput = LspFundingPolicy | LspFundingPolicyJson;

type OptionalFundingTermOverrides = Partial<
  Pick<
    PlainCkbFundingTermsOptions,
    | 'shutdownScript'
    | 'commitmentDelayEpoch'
    | 'commitmentFeeRate'
    | 'fundingFeeRate'
    | 'closeFeeRate'
    | 'maxFundingFee'
    | 'maxWalletDebit'
    | 'tlcExpiryDeltaMs'
  >
>;

function normalizePolicy(policy: PolicyInput): LspFundingPolicy {
  if (!policy || typeof policy !== 'object') {
    throw new FiberLspError('INVALID_ARGUMENT', 'LSP funding policy must be an object');
  }
  if (typeof policy.remoteFundingAmount === 'bigint') {
    return policy as LspFundingPolicy;
  }
  return parseLspFundingPolicy(policy as LspFundingPolicyJson);
}

function createCccRpcTransport(options: {
  url: string;
  headers?: ResolveSecp256k1FundingDepOptions['headers'];
  timeoutMs?: number;
  fetch?: typeof fetch;
}) {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  return {
    async request(payload: unknown): Promise<unknown> {
      const extraHeaders =
        typeof options.headers === 'function' ? await options.headers() : options.headers;
      const headers = new Headers(extraHeaders);
      headers.set('content-type', 'application/json');
      const response = await fetchImpl(options.url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new FiberLspError('NETWORK', `CKB RPC returned HTTP ${response.status}`);
      }
      return response.json();
    },
  };
}

function toCccTransaction(tx: Transaction): ccc.Transaction {
  return JsonRpcTransformers.transactionTo({
    ...tx,
    outputs: tx.outputs.map((output) => ({ ...output, type: output.type ?? undefined })),
  });
}

function fromCccTransaction(tx: ccc.Transaction): Transaction {
  const rpcTx = JsonRpcTransformers.transactionFrom(tx);
  return {
    version: rpcTx.version as Hex,
    cell_deps: rpcTx.cell_deps.map((dep) => ({
      out_point: {
        tx_hash: dep.out_point.tx_hash as Hex,
        index: dep.out_point.index as Hex,
      },
      dep_type: dep.dep_type as CellDep['dep_type'],
    })),
    header_deps: rpcTx.header_deps as Hex[],
    inputs: rpcTx.inputs.map((input) => ({
      since: input.since as Hex,
      previous_output: {
        tx_hash: input.previous_output.tx_hash as Hex,
        index: input.previous_output.index as Hex,
      },
    })),
    outputs: rpcTx.outputs.map((output) => ({
      capacity: output.capacity as Hex,
      lock: output.lock as Script,
      type: (output.type ?? null) as Script | null,
    })),
    outputs_data: rpcTx.outputs_data as Hex[],
    witnesses: rpcTx.witnesses as Hex[],
  };
}

function sameLockTemplate(left: Script, right: Script): boolean {
  return (
    left.code_hash.toLowerCase() === right.code_hash.toLowerCase() &&
    left.hash_type === right.hash_type
  );
}

export interface ResolveCccSecp256k1FundingDepOptions
  extends Omit<ResolveSecp256k1FundingDepOptions, 'verifyGenesisLockType'> {
  /** CCC client used to read the expected `Secp256k1Blake160` known script code hash. */
  client: ccc.Client;
}

export interface ResolvedCccSecp256k1FundingDep extends ResolvedSecp256k1FundingDep {
  /** The `Secp256k1Blake160` known script metadata from CCC. */
  knownLock: ccc.ScriptInfo;
}

/**
 * Resolve the CKB genesis secp256k1-blake160 `dep_group` CellDep and verify
 * that its genesis type hash matches CCC's `KnownScript.Secp256k1Blake160`.
 */
export async function resolveCccSecp256k1FundingDep(
  options: ResolveCccSecp256k1FundingDepOptions,
): Promise<ResolvedCccSecp256k1FundingDep> {
  const { client, ...rpcOptions } = options;
  const knownLock = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  if (knownLock.hashType !== 'type') {
    throw new FiberLspError('VERIFICATION', 'Expected Secp256k1Blake160 hashType to be "type"');
  }
  const resolved = await resolveSecp256k1FundingDep({
    ...rpcOptions,
    verifyGenesisLockType: (script) =>
      JsonRpcTransformers.scriptTo(script).hash().toLowerCase() ===
      knownLock.codeHash.toLowerCase(),
  });
  return { ...resolved, knownLock };
}

async function resolveKnownScriptCellDeps(
  client: ccc.Client,
  script: Script,
  knownScripts: readonly ccc.KnownScript[],
  genesisRpc?: {
    ckbRpcUrl: string;
    headers?: ResolveSecp256k1FundingDepOptions['headers'];
    timeoutMs?: number;
    fetch?: typeof fetch;
  },
): Promise<CellDep[] | null> {
  const codeHash = script.code_hash.toLowerCase();
  for (const known of knownScripts) {
    let info: ccc.ScriptInfo;
    try {
      info = await client.getKnownScript(known);
    } catch {
      continue;
    }
    if (info.codeHash.toLowerCase() !== codeHash || info.hashType !== script.hash_type) {
      continue;
    }
    if (known === ccc.KnownScript.Secp256k1Blake160 && genesisRpc) {
      const { cellDep } = await resolveCccSecp256k1FundingDep({
        client,
        ...genesisRpc,
      });
      return [cellDep];
    }
    return info.cellDeps.map((depInfo) => {
      const dep = JsonRpcTransformers.cellDepFrom(depInfo.cellDep);
      return {
        out_point: {
          tx_hash: dep.out_point.tx_hash as Hex,
          index: dep.out_point.index as Hex,
        },
        dep_type: dep.dep_type as CellDep['dep_type'],
      };
    });
  }
  return null;
}

export interface SignCccSecp256k1FundingTransactionOptions {
  transaction: Transaction;
  client: ccc.Client;
  /** The exact secp256k1-blake160 lock script whose inputs should be signed. */
  lockScript: Script;
  /** Raw 32-byte private key (Uint8Array or 0x-prefixed hex). */
  privateKey: Uint8Array | Hex;
}

/**
 * Sign only the inputs belonging to `lockScript` in a plain-CKB funding
 * transaction using a restricted CCC secp256k1 signer (no ACP lookup, no
 * `cell_deps` mutation, strict lock-template and public-key-hash binding checks).
 */
export async function signCccSecp256k1FundingTransaction(
  options: SignCccSecp256k1FundingTransactionOptions,
): Promise<Transaction> {
  const { transaction, client, lockScript, privateKey } = options;
  const knownLock = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  if (
    lockScript.code_hash.toLowerCase() !== knownLock.codeHash.toLowerCase() ||
    lockScript.hash_type !== knownLock.hashType
  ) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'lockScript does not match CCC KnownScript.Secp256k1Blake160',
    );
  }
  const lock = JsonRpcTransformers.scriptTo(lockScript);

  // Restrict signing to this exact lock group; never consult ACP or mutate cell_deps.
  class LocalFundingSigner extends ccc.SignerCkbPrivateKey {
    override getRelatedScripts() {
      return Promise.resolve([{ script: lock, cellDeps: [] }]);
    }
  }

  const signer = new LocalFundingSigner(client, privateKey);
  if (ccc.hashCkb(signer.publicKey).slice(0, 42).toLowerCase() !== lockScript.args.toLowerCase()) {
    throw new FiberLspError(
      'AUTH',
      'Private key does not match the configured secp256k1 funding lock script',
    );
  }

  const cccTx = toCccTransaction(transaction);
  await cccTx.prepareSighashAllWitness(lock, 65, client);
  const signed = await signer.signOnlyTransaction(cccTx);
  return fromCccTransaction(signed);
}

export interface CreateCccSecp256k1FundingWalletOptions extends OptionalFundingTermOverrides {
  client: ccc.Client;
  /** User wallet's secp256k1-blake160 lock script. */
  lockScript: Script;
  /** Cell deps required to unlock `lockScript` (typically `[cellDep]` from `resolveCccSecp256k1FundingDep`). */
  fundingLockScriptCellDeps: readonly CellDep[];
  /** LSP funding policy from `fetchLspFundingPolicy` (raw or JSON form). */
  policy: PolicyInput;
  /** User's channel contribution in shannons. */
  fundingAmount: bigint;
  /** Independently trusted CKB chain provider for live cell verification. */
  chain: Pick<ChainProvider, 'getLiveCell'>;
  /**
   * Fetch the 32-byte private key only when signing an already-verified funding
   * transaction. If a `Uint8Array` is returned, that buffer is zeroed in
   * `finally` (note: `@ckb-ccc/core`'s `SignerCkbPrivateKey` still holds an
   * internal hex string copy until GC).
   */
  getPrivateKey: () => Uint8Array | Hex | Promise<Uint8Array | Hex>;
  /** Optional storage lock guard (`BrowserStorage` or `FileStorage`). */
  storage?: Pick<Storage, 'isLocked' | 'lockVersion'>;
  /** Additional cell deps needed to unlock the LSP counterparty's inputs. */
  counterpartyCellDeps?: readonly CellDep[];
  /** Advanced override replacing the default `transaction.cell_deps` allowlist. */
  allowedCellDeps?: readonly CellDep[];
}

/**
 * Create a `FundingWallet` backed by an on-demand secp256k1 private key (for
 * example from encrypted `BrowserStorage`/`FileStorage`, KMS, or `offckb`).
 *
 * Combines `createPlainCkbFundingWallet` verification with restricted CCC
 * sighash-all signing and best-effort `Uint8Array` buffer zeroization.
 */
export function createCccSecp256k1FundingWallet(
  options: CreateCccSecp256k1FundingWalletOptions,
): FundingWallet {
  const policy = normalizePolicy(options.policy);
  return createPlainCkbFundingWallet({
    fundingAmount: options.fundingAmount,
    remoteFundingAmount: policy.remoteFundingAmount,
    minimumFundingAmount: policy.minimumFundingAmount,
    fundingLockScript: options.lockScript,
    fundingLockScriptCellDeps: options.fundingLockScriptCellDeps,
    counterpartyLock: policy.counterpartyLock,
    chain: options.chain,
    storage: options.storage,
    counterpartyCellDeps: options.counterpartyCellDeps,
    allowedCellDeps: options.allowedCellDeps,
    shutdownScript: options.shutdownScript,
    commitmentDelayEpoch: options.commitmentDelayEpoch,
    commitmentFeeRate: options.commitmentFeeRate,
    fundingFeeRate: options.fundingFeeRate,
    closeFeeRate: options.closeFeeRate,
    maxFundingFee: options.maxFundingFee,
    maxWalletDebit: options.maxWalletDebit,
    tlcExpiryDeltaMs: options.tlcExpiryDeltaMs,
    sign: async (tx) => {
      const key = await options.getPrivateKey();
      try {
        return await signCccSecp256k1FundingTransaction({
          transaction: tx,
          client: options.client,
          lockScript: options.lockScript,
          privateKey: key,
        });
      } finally {
        if (key instanceof Uint8Array) {
          key.fill(0);
        }
      }
    },
  });
}

export interface CreateCccStorageFundingAccountOptions {
  /** Unlocked `BrowserStorage` or `FileStorage` that seals the funding private key. */
  storage: Storage;
  /** Independently trusted CKB chain provider for live cell verification. */
  chain: Pick<ChainProvider, 'getLiveCell'>;
  /** Trusted CKB JSON-RPC URL (or same-origin `/api/ckb` proxy) for genesis dep & CCC queries. */
  ckbRpcUrl: string;
  /** LSP funding policy from `fetchLspFundingPolicy` (raw or JSON form). */
  policy: PolicyInput;
  /** Optional custom CCC client. Defaults to `new ccc.ClientPublicTestnet({ url: ckbRpcUrl, fallbacks: [] })`. */
  client?: ccc.Client;
  /** Optional extra headers forwarded to both genesis dep resolution and the default CCC client. */
  headers?: ResolveSecp256k1FundingDepOptions['headers'];
  /** Optional request timeout forwarded to both genesis dep resolution and the default CCC client. */
  timeoutMs?: number;
  /** Optional custom `fetch` forwarded to both genesis dep resolution and the default CCC client. */
  fetch?: typeof fetch;
  /** Optional additional cell deps needed to unlock the LSP counterparty's inputs. */
  counterpartyCellDeps?: readonly CellDep[];
  /**
   * 64-char lowercase hex key slot in `storage`. Defaults to
   * `DEFAULT_CCC_FUNDING_KEY_ID`.
   */
  keyId?: string;
  /** Storage lock name used when creating the funding key. Defaults to `fiber-lsp/funding-key/${keyId}`. */
  lockName?: string;
}

export interface CccStorageFundingAccount {
  /** CKB deposit address for this encrypted funding account. */
  address: string;
  /** Secp256k1-blake160 lock script for this funding account. */
  lockScript: Script;
  /** Genesis secp256k1 `dep_group` CellDep verified against CCC. */
  fundingDep: CellDep;
  /** Parsed LSP funding policy. */
  policy: LspFundingPolicy;
  /** Create a verified `FundingWallet` for opening a channel with `fundingAmount` shannons. */
  createWallet(fundingAmount: bigint, overrides?: OptionalFundingTermOverrides): FundingWallet;
}

/**
 * Create or restore an encrypted secp256k1 funding account inside `BrowserStorage`
 * or `FileStorage` without hand-rolling key storage, genesis dep verification,
 * or CCC `LocalSigner` boilerplate.
 */
export async function createCccStorageFundingAccount(
  options: CreateCccStorageFundingAccountOptions,
): Promise<CccStorageFundingAccount> {
  const keyId = options.keyId ?? DEFAULT_CCC_FUNDING_KEY_ID;
  if (!KEY_ID_REGEX.test(keyId)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'keyId must be a 64-character lowercase hex string',
    );
  }
  const lockName = options.lockName ?? `fiber-lsp/funding-key/${keyId}`;
  const policy = normalizePolicy(options.policy);
  const client =
    options.client ??
    new ccc.ClientPublicTestnet({
      url: options.ckbRpcUrl,
      fallbacks: [],
      ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      ...(options.headers || options.fetch || options.timeoutMs !== undefined
        ? {
            transport: createCccRpcTransport({
              url: options.ckbRpcUrl,
              headers: options.headers,
              timeoutMs: options.timeoutMs,
              fetch: options.fetch,
            }),
          }
        : {}),
    });

  const { cellDep: fundingDep, knownLock } = await resolveCccSecp256k1FundingDep({
    client,
    ckbRpcUrl: options.ckbRpcUrl,
    headers: options.headers,
    timeoutMs: options.timeoutMs,
    fetch: options.fetch,
  });

  const key = await options.storage.withLock(lockName, async () => {
    try {
      return await options.storage.getRootKey(keyId);
    } catch (error) {
      if (!(error instanceof FiberLspError) || error.code !== 'NOT_FOUND') throw error;
      const created = globalThis.crypto.getRandomValues(new Uint8Array(32));
      try {
        await options.storage.commit([], [{ tenantId: keyId, key: created }]);
        return created;
      } catch (failure) {
        created.fill(0);
        throw failure;
      }
    }
  });

  let lock: ccc.Script;
  try {
    const signer = new ccc.SignerCkbPrivateKey(client, key);
    lock = ccc.Script.from({ ...knownLock, args: ccc.hashCkb(signer.publicKey).slice(0, 42) });
  } finally {
    key.fill(0);
  }

  const lockScript = JsonRpcTransformers.scriptFrom(lock) as Script;
  const address = ccc.Address.fromScript(lock, client).toString();

  return {
    address,
    lockScript,
    fundingDep,
    policy,
    createWallet(fundingAmount, overrides = {}) {
      return createCccSecp256k1FundingWallet({
        ...overrides,
        client,
        lockScript,
        fundingLockScriptCellDeps: [fundingDep],
        counterpartyCellDeps: options.counterpartyCellDeps,
        policy,
        fundingAmount,
        chain: options.chain,
        storage: options.storage,
        getPrivateKey: () => options.storage.getRootKey(keyId),
      });
    },
  };
}

export interface CreateCccPlainCkbFundingWalletOptions extends OptionalFundingTermOverrides {
  /** Any connected CCC signer (JoyID, Passkey, MetaMask/OmniLock, UTXO Global, `SignerCkbPrivateKey`, etc.). */
  signer: ccc.Signer;
  /** LSP funding policy from `fetchLspFundingPolicy` (raw or JSON form). */
  policy: PolicyInput;
  /** User's channel contribution in shannons. */
  fundingAmount: bigint;
  /** Independently trusted CKB chain provider for live cell verification. */
  chain: Pick<ChainProvider, 'getLiveCell'>;
  /**
   * Optional trusted CKB JSON-RPC URL used to resolve on-chain genesis
   * `Secp256k1Blake160` cell deps for verification (useful on devnet).
   * Note: built-in CCC signers like `SignerCkbPrivateKey` still read cell deps
   * from `signer.client.getKnownScript(...)` inside `prepareTransaction`; for
   * raw secp256k1 private keys on local devnet, prefer
   * `createCccSecp256k1FundingWallet` or configure devnet `scripts` on `client`.
   */
  ckbRpcUrl?: string;
  /** Optional extra headers for the genesis `get_block_by_number` RPC call. */
  headers?: ResolveSecp256k1FundingDepOptions['headers'];
  /** Optional request timeout for the genesis RPC call. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Known scripts to search when auto-resolving lock cell deps. Defaults to `Object.values(ccc.KnownScript)`. */
  knownScripts?: readonly ccc.KnownScript[];
  /** Explicit cell deps for the user's lock script (overrides auto-resolution). */
  fundingLockScriptCellDeps?: readonly CellDep[];
  /** Explicit cell deps for the LSP counterparty's lock script (overrides auto-resolution). */
  counterpartyCellDeps?: readonly CellDep[];
  /** Advanced override replacing the default `transaction.cell_deps` allowlist. */
  allowedCellDeps?: readonly CellDep[];
  /** Optional storage lock guard (`BrowserStorage` or `FileStorage`). */
  storage?: Pick<Storage, 'isLocked' | 'lockVersion'>;
}

/**
 * Create a verified plain-CKB `FundingWallet` from any connected CCC `Signer`
 * (JoyID, Passkey, MetaMask/OmniLock, UTXO Global, `SignerCkbPrivateKey`, etc.).
 *
 * Automatically resolves the signer's funding lock script, lock cell deps, and
 * (when the user and LSP use different lock scripts, e.g. JoyID + secp256k1)
 * the counterparty's `counterpartyCellDeps`, then verifies every UTXO and raw
 * transaction invariant before and after signing.
 */
export async function createCccPlainCkbFundingWallet(
  options: CreateCccPlainCkbFundingWalletOptions,
): Promise<FundingWallet> {
  const { signer } = options;
  const policy = normalizePolicy(options.policy);
  const knownScripts = options.knownScripts ?? Object.values(ccc.KnownScript);
  const genesisRpc = options.ckbRpcUrl
    ? {
        ckbRpcUrl: options.ckbRpcUrl,
        headers: options.headers,
        timeoutMs: options.timeoutMs,
        fetch: options.fetch,
      }
    : undefined;

  const addressObj = await signer.getRecommendedAddressObj();
  const fundingLockScript = JsonRpcTransformers.scriptFrom(addressObj.script) as Script;

  const fundingLockScriptCellDeps =
    options.fundingLockScriptCellDeps ??
    (await resolveKnownScriptCellDeps(signer.client, fundingLockScript, knownScripts, genesisRpc));
  if (!fundingLockScriptCellDeps || fundingLockScriptCellDeps.length === 0) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'Unable to auto-resolve fundingLockScriptCellDeps for signer lock; pass fundingLockScriptCellDeps explicitly',
    );
  }

  let counterpartyCellDeps = options.counterpartyCellDeps;
  if (
    counterpartyCellDeps === undefined &&
    !sameLockTemplate(fundingLockScript, policy.counterpartyLock)
  ) {
    const resolvedCounterparty = await resolveKnownScriptCellDeps(
      signer.client,
      policy.counterpartyLock,
      knownScripts,
      genesisRpc,
    );
    if (resolvedCounterparty && resolvedCounterparty.length > 0) {
      counterpartyCellDeps = resolvedCounterparty;
    }
  }

  return createPlainCkbFundingWallet({
    fundingAmount: options.fundingAmount,
    remoteFundingAmount: policy.remoteFundingAmount,
    minimumFundingAmount: policy.minimumFundingAmount,
    fundingLockScript,
    fundingLockScriptCellDeps,
    counterpartyLock: policy.counterpartyLock,
    counterpartyCellDeps,
    allowedCellDeps: options.allowedCellDeps,
    chain: options.chain,
    storage: options.storage,
    shutdownScript: options.shutdownScript,
    commitmentDelayEpoch: options.commitmentDelayEpoch,
    commitmentFeeRate: options.commitmentFeeRate,
    fundingFeeRate: options.fundingFeeRate,
    closeFeeRate: options.closeFeeRate,
    maxFundingFee: options.maxFundingFee,
    maxWalletDebit: options.maxWalletDebit,
    tlcExpiryDeltaMs: options.tlcExpiryDeltaMs,
    sign: async (tx) => {
      const cccTx = toCccTransaction(tx);
      const signed = await signer.signTransaction(cccTx);
      return fromCccTransaction(signed);
    },
  });
}
