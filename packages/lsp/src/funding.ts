import type {
  CellDep,
  ChainProvider,
  FundingTerms,
  FundingWallet,
  Hex,
  NetworkConfig,
  OutPoint,
  Script,
  Storage,
  Transaction,
} from 'fiber-lsp-sdk';
import { FiberLspError } from 'fiber-lsp-sdk';
import { MAX_SHANNONS, SHANNONS_PER_CKB } from './amounts.js';

/** Default CKB commitment delay: EpochNumberWithFraction(1, 0, 1). */
export const DEFAULT_COMMITMENT_DELAY_EPOCH = 1099511627777n;
/** Default CKB fee rate in shannons per kB. */
export const DEFAULT_FUNDING_FEE_RATE = 1000n;
/** Default maximum funding fee cap (1 CKB). */
export const DEFAULT_MAX_FUNDING_FEE = SHANNONS_PER_CKB;

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const HEX_QUANTITY = /^0x[0-9a-fA-F]+$/;
const HEX_32_BYTES = /^0x[0-9a-f]{64}$/;
const HEX_20_BYTES = /^0x[0-9a-f]{40}$/;
const VALID_HASH_TYPES = new Set(['data', 'type', 'data1', 'data2']);
const VALID_DEP_TYPES = new Set(['code', 'dep_group']);

function verify(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new FiberLspError('VERIFICATION', detail);
}

/** Structural equality for two CKB scripts. */
export function sameScript(
  left: Script | null | undefined,
  right: Script | null | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.code_hash === right.code_hash &&
    left.hash_type === right.hash_type &&
    left.args === right.args
  );
}

function isValidScript(value: unknown): value is Script {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<Script>;
  return (
    typeof s.code_hash === 'string' &&
    HEX_32_BYTES.test(s.code_hash) &&
    typeof s.hash_type === 'string' &&
    VALID_HASH_TYPES.has(s.hash_type) &&
    typeof s.args === 'string' &&
    /^0x(?:[0-9a-f]{2})*$/.test(s.args)
  );
}

function isValidCellDep(value: unknown): value is CellDep {
  if (!value || typeof value !== 'object') return false;
  const d = value as Partial<CellDep>;
  return (
    typeof d.dep_type === 'string' &&
    VALID_DEP_TYPES.has(d.dep_type) &&
    Boolean(d.out_point) &&
    typeof d.out_point === 'object' &&
    typeof d.out_point.tx_hash === 'string' &&
    HEX_32_BYTES.test(d.out_point.tx_hash) &&
    typeof d.out_point.index === 'string' &&
    HEX_QUANTITY.test(d.out_point.index)
  );
}

function parseHexBigInt(
  value: unknown,
  field: string,
  code: 'INVALID_ARGUMENT' | 'VERIFICATION' = 'INVALID_ARGUMENT',
): bigint {
  if (typeof value !== 'string' || !HEX_QUANTITY.test(value)) {
    throw new FiberLspError(code, `${field} must be a hex quantity string`);
  }
  return BigInt(value);
}

function sameCellDep(left: CellDep, right: CellDep): boolean {
  if (!isValidCellDep(left) || !isValidCellDep(right)) return false;
  return (
    left.dep_type === right.dep_type &&
    left.out_point.tx_hash === right.out_point.tx_hash &&
    BigInt(left.out_point.index) === BigInt(right.out_point.index)
  );
}

function sameCellDepList(
  left: readonly CellDep[] | undefined,
  right: readonly CellDep[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((dep, idx) => sameCellDep(dep, b[idx]));
}

function canonicalScript(script: Script | null | undefined) {
  if (!script) return null;
  return {
    code_hash: script.code_hash,
    hash_type: script.hash_type,
    args: script.args,
  };
}

function rawTransactionCanonical(tx: Transaction): string {
  return JSON.stringify({
    version: tx.version,
    cell_deps: tx.cell_deps.map((dep) => ({
      dep_type: dep.dep_type,
      out_point: { tx_hash: dep.out_point.tx_hash, index: dep.out_point.index },
    })),
    header_deps: [...tx.header_deps],
    inputs: tx.inputs.map((input) => ({
      since: input.since,
      previous_output: {
        tx_hash: input.previous_output.tx_hash,
        index: input.previous_output.index,
      },
    })),
    outputs: tx.outputs.map((output) => ({
      capacity: output.capacity,
      lock: canonicalScript(output.lock),
      type: canonicalScript(output.type),
    })),
    outputs_data: [...tx.outputs_data],
  });
}

/**
 * Operator-advertised channel funding policy fetched from the LSP node's
 * `node_info` RPC.
 */
export interface LspFundingPolicy {
  /** LSP node's default funding lock script (used to verify counterparty inputs/change). */
  counterpartyLock: Script;
  /** LSP's auto-accept inbound CKB contribution in shannons. */
  remoteFundingAmount: bigint;
  /** Minimum user CKB funding amount required for auto-accept in shannons. */
  minimumFundingAmount: bigint;
}

/** JSON-safe representation of `LspFundingPolicy` (hex quantities instead of bigint). */
export interface LspFundingPolicyJson {
  counterpartyLock: Script;
  remoteFundingAmount: Hex;
  minimumFundingAmount: Hex;
}

/** Serialize an `LspFundingPolicy` for JSON transport (e.g. `/api/wallet/config`). */
export function toLspFundingPolicyJson(policy: LspFundingPolicy): LspFundingPolicyJson {
  return {
    counterpartyLock: structuredClone(policy.counterpartyLock),
    remoteFundingAmount: `0x${policy.remoteFundingAmount.toString(16)}`,
    minimumFundingAmount: `0x${policy.minimumFundingAmount.toString(16)}`,
  };
}

/** Parse and validate a JSON-delivered `LspFundingPolicy`. */
export function parseLspFundingPolicy(json: LspFundingPolicyJson): LspFundingPolicy {
  if (!json || typeof json !== 'object') {
    throw new FiberLspError('INVALID_ARGUMENT', 'LSP funding policy must be an object');
  }
  if (!isValidScript(json.counterpartyLock)) {
    throw new FiberLspError('INVALID_ARGUMENT', 'counterpartyLock must be a valid CKB Script');
  }
  const remoteFundingAmount = parseHexBigInt(json.remoteFundingAmount, 'remoteFundingAmount');
  const minimumFundingAmount = parseHexBigInt(json.minimumFundingAmount, 'minimumFundingAmount');
  if (remoteFundingAmount > MAX_SHANNONS || minimumFundingAmount > MAX_SHANNONS) {
    throw new FiberLspError('INVALID_ARGUMENT', 'LSP funding policy amounts exceed u64 range');
  }
  return {
    counterpartyLock: structuredClone(json.counterpartyLock),
    remoteFundingAmount,
    minimumFundingAmount,
  };
}

export interface FetchLspFundingPolicyOptions {
  /** LSP node JSON-RPC URL. */
  rpcUrl: string;
  /** Token with `read("node")` permission (e.g. the server-side operator token). */
  token: string | (() => string | Promise<string>);
  /** Request timeout in milliseconds. Default 15_000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Query the LSP node's `node_info` RPC and extract the counterparty lock script
 * and auto-accept funding limits. Typically called on your backend (with the
 * operator token) and exposed to browser clients via `toLspFundingPolicyJson`.
 */
export async function fetchLspFundingPolicy(
  options: FetchLspFundingPolicyOptions,
): Promise<LspFundingPolicy> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new FiberLspError('INVALID_ARGUMENT', 'timeoutMs must be a positive finite number');
  }
  const token = (
    typeof options.token === 'function' ? await options.token() : options.token
  ).trim();
  const headers = new Headers({ 'content-type': 'application/json' });
  if (token) headers.set('authorization', `Bearer ${token}`);
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(options.rpcUrl, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'node_info', params: [] }),
      signal,
    });
  } catch (error) {
    throw new FiberLspError(
      'NETWORK',
      `LSP node_info request failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!response.ok) {
    const code = response.status === 401 || response.status === 403 ? 'AUTH' : 'NETWORK';
    throw new FiberLspError(code, `LSP node_info returned HTTP ${response.status}`);
  }
  let body: { result?: Record<string, unknown>; error?: { code: number; message: string } };
  try {
    body = (await response.json()) as typeof body;
  } catch (error) {
    if (signal.aborted) {
      throw new FiberLspError('NETWORK', 'LSP node_info timed out while reading response', {
        cause: error,
      });
    }
    throw new FiberLspError('RPC', 'LSP node_info returned invalid JSON', { cause: error });
  }
  if (!body || typeof body !== 'object') {
    throw new FiberLspError('RPC', 'LSP node_info returned a non-object JSON payload');
  }
  if (body.error) {
    throw new FiberLspError(
      'RPC',
      `LSP node_info failed: ${body.error.code} ${body.error.message}`,
    );
  }
  const info = body.result;
  if (!info || typeof info !== 'object') {
    throw new FiberLspError('RPC', 'LSP node_info returned no result');
  }
  return parseLspFundingPolicy({
    counterpartyLock: info.default_funding_lock_script as Script,
    remoteFundingAmount: info.auto_accept_channel_ckb_funding_amount as Hex,
    minimumFundingAmount: info.open_channel_auto_accept_min_ckb_funding_amount as Hex,
  });
}

export interface ResolveSecp256k1FundingDepOptions {
  /** Trusted CKB JSON-RPC URL (or same-origin read-only CKB RPC proxy). */
  ckbRpcUrl: string;
  /** Optional extra headers for the CKB RPC endpoint. */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  /**
   * Optional predicate to verify the genesis default-lock cell's type script
   * matches the caller's expected secp256k1 lock code hash.
   */
  verifyGenesisLockType?: (typeScript: Script) => boolean;
  /** Request timeout in milliseconds. Default 15_000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface ResolvedSecp256k1FundingDep {
  /** The `dep_group` cell dep for the CKB default secp256k1 lock. */
  cellDep: CellDep;
  /** The type script on genesis tx[0].outputs[1] (the default lock code cell). */
  genesisLockType: Script;
}

/**
 * Resolve the CKB genesis secp256k1-blake160 `dep_group` CellDep via plain
 * `get_block_by_number("0x0")`, without coupling to any specific wallet library.
 */
export async function resolveSecp256k1FundingDep(
  options: ResolveSecp256k1FundingDepOptions,
): Promise<ResolvedSecp256k1FundingDep> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new FiberLspError('INVALID_ARGUMENT', 'timeoutMs must be a positive finite number');
  }
  const extraHeaders =
    typeof options.headers === 'function' ? await options.headers() : options.headers;
  const headers = new Headers(extraHeaders);
  headers.set('content-type', 'application/json');
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(options.ckbRpcUrl, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'get_block_by_number',
        params: ['0x0'],
      }),
      signal,
    });
  } catch (error) {
    throw new FiberLspError(
      'NETWORK',
      `CKB get_block_by_number failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!response.ok) {
    throw new FiberLspError('NETWORK', `CKB get_block_by_number returned HTTP ${response.status}`);
  }
  let body: {
    result?: { transactions?: Array<Transaction & { hash?: Hex }> } | null;
    error?: { code: number; message: string };
  };
  try {
    body = (await response.json()) as typeof body;
  } catch (error) {
    if (signal.aborted) {
      throw new FiberLspError(
        'NETWORK',
        'CKB get_block_by_number timed out while reading response',
        {
          cause: error,
        },
      );
    }
    throw new FiberLspError('RPC', 'CKB get_block_by_number returned invalid JSON', {
      cause: error,
    });
  }
  if (!body || typeof body !== 'object') {
    throw new FiberLspError('RPC', 'CKB get_block_by_number returned a non-object JSON payload');
  }
  if (body.error) {
    throw new FiberLspError(
      'RPC',
      `CKB get_block_by_number failed: ${body.error.code} ${body.error.message}`,
    );
  }
  const genesis = body.result;
  const genesisLockType = genesis?.transactions?.[0]?.outputs?.[1]?.type;
  const depGroupTxHash = genesis?.transactions?.[1]?.hash;
  verify(
    genesisLockType && isValidScript(genesisLockType),
    'CKB genesis block lacks the expected default lock cell type script',
  );
  verify(
    typeof depGroupTxHash === 'string' && HEX_32_BYTES.test(depGroupTxHash),
    'CKB genesis block lacks the default-lock dep group transaction',
  );
  if (options.verifyGenesisLockType) {
    verify(
      options.verifyGenesisLockType(genesisLockType),
      'CKB genesis default lock type script does not match expected secp256k1 lock',
    );
  }
  return {
    cellDep: {
      out_point: { tx_hash: depGroupTxHash, index: '0x0' },
      dep_type: 'dep_group',
    },
    genesisLockType,
  };
}

export interface PlainCkbFundingTermsOptions {
  /** User's CKB channel contribution in shannons. */
  fundingAmount: bigint;
  /** LSP's inbound CKB contribution in shannons. */
  remoteFundingAmount: bigint;
  /** Optional minimum user contribution advertised by the LSP. */
  minimumFundingAmount?: bigint;
  /** User wallet's funding lock script. */
  fundingLockScript: Script;
  /** Cooperative close refund lock script. Defaults to `fundingLockScript`. */
  shutdownScript?: Script;
  /** Cell deps required to unlock `fundingLockScript` inputs. */
  fundingLockScriptCellDeps: readonly CellDep[];
  /** Commitment delay epoch. Defaults to `DEFAULT_COMMITMENT_DELAY_EPOCH`. */
  commitmentDelayEpoch?: bigint;
  /** Commitment fee rate in shannons/kB. Defaults to `DEFAULT_FUNDING_FEE_RATE`. */
  commitmentFeeRate?: bigint;
  /** Funding fee rate in shannons/kB. Defaults to `DEFAULT_FUNDING_FEE_RATE`. */
  fundingFeeRate?: bigint;
  /** Close fee rate in shannons/kB. Defaults to `DEFAULT_FUNDING_FEE_RATE`. */
  closeFeeRate?: bigint;
  /** Maximum funding transaction fee in shannons. Defaults to `DEFAULT_MAX_FUNDING_FEE` (1 CKB). */
  maxFundingFee?: bigint;
  /** Maximum total CKB debited from user's wallet. Defaults to `fundingAmount + maxFundingFee`. */
  maxWalletDebit?: bigint;
  tlcExpiryDeltaMs?: number;
}

/** Construct and validate plain-CKB `FundingTerms` with safe defaults. */
export function buildPlainCkbFundingTerms(options: PlainCkbFundingTermsOptions): FundingTerms {
  const {
    fundingAmount,
    remoteFundingAmount,
    minimumFundingAmount,
    fundingLockScript,
    shutdownScript = fundingLockScript,
    fundingLockScriptCellDeps,
    commitmentDelayEpoch = DEFAULT_COMMITMENT_DELAY_EPOCH,
    commitmentFeeRate = DEFAULT_FUNDING_FEE_RATE,
    fundingFeeRate = DEFAULT_FUNDING_FEE_RATE,
    closeFeeRate = DEFAULT_FUNDING_FEE_RATE,
    maxFundingFee = DEFAULT_MAX_FUNDING_FEE,
    tlcExpiryDeltaMs,
  } = options;
  const maxWalletDebit = options.maxWalletDebit ?? fundingAmount + maxFundingFee;

  if (fundingAmount <= 0n || fundingAmount > MAX_SHANNONS) {
    throw new FiberLspError('INVALID_ARGUMENT', 'fundingAmount must be positive and within u64');
  }
  if (remoteFundingAmount < 0n || remoteFundingAmount > MAX_SHANNONS) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'remoteFundingAmount must be non-negative and within u64',
    );
  }
  if (fundingAmount + remoteFundingAmount > MAX_SHANNONS) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'Combined fundingAmount + remoteFundingAmount exceeds u64 capacity range',
    );
  }
  if (minimumFundingAmount !== undefined && fundingAmount < minimumFundingAmount) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      `fundingAmount (${fundingAmount}) is below the LSP minimum (${minimumFundingAmount})`,
    );
  }
  if (maxFundingFee < 0n || maxFundingFee > MAX_SHANNONS) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'maxFundingFee must be non-negative and within u64',
    );
  }
  if (maxWalletDebit < fundingAmount || maxWalletDebit > MAX_SHANNONS) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'maxWalletDebit must be at least fundingAmount and within u64',
    );
  }
  for (const [name, value] of [
    ['commitmentDelayEpoch', commitmentDelayEpoch],
    ['commitmentFeeRate', commitmentFeeRate],
    ['fundingFeeRate', fundingFeeRate],
    ['closeFeeRate', closeFeeRate],
  ] as const) {
    if (value < 0n || value > MAX_SHANNONS) {
      throw new FiberLspError('INVALID_ARGUMENT', `${name} must be non-negative and within u64`);
    }
  }
  if (
    tlcExpiryDeltaMs !== undefined &&
    (!Number.isSafeInteger(tlcExpiryDeltaMs) || tlcExpiryDeltaMs <= 0)
  ) {
    throw new FiberLspError('INVALID_ARGUMENT', 'tlcExpiryDeltaMs must be a positive safe integer');
  }
  if (!isValidScript(fundingLockScript)) {
    throw new FiberLspError('INVALID_ARGUMENT', 'fundingLockScript must be a valid CKB Script');
  }
  if (!isValidScript(shutdownScript)) {
    throw new FiberLspError('INVALID_ARGUMENT', 'shutdownScript must be a valid CKB Script');
  }
  if (
    !Array.isArray(fundingLockScriptCellDeps) ||
    !fundingLockScriptCellDeps.every(isValidCellDep)
  ) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'fundingLockScriptCellDeps must be an array of valid CellDep objects',
    );
  }

  return {
    fundingAmount,
    remoteFundingAmount,
    fundingLockScript: structuredClone(fundingLockScript),
    shutdownScript: structuredClone(shutdownScript),
    fundingLockScriptCellDeps: structuredClone([...fundingLockScriptCellDeps]),
    commitmentDelayEpoch,
    commitmentFeeRate,
    fundingFeeRate,
    closeFeeRate,
    maxFundingFee,
    maxWalletDebit,
    ...(tlcExpiryDeltaMs !== undefined ? { tlcExpiryDeltaMs } : {}),
  };
}

export interface VerifyPlainCkbFundingOptions {
  transaction: Transaction;
  /** The terms delivered back across the SDK boundary (untrusted; compared to `expectedTerms`). */
  terms: FundingTerms;
  /** The wallet's authoritative funding terms. */
  expectedTerms: FundingTerms;
  network: NetworkConfig;
  /** LSP node's funding lock script; inputs/change must belong exclusively to user or counterparty. */
  counterpartyLock: Script;
  chain: Pick<ChainProvider, 'getLiveCell'>;
  /**
   * Additional cell deps required to unlock the LSP counterparty's inputs
   * (for example the genesis secp256k1 `dep_group` when the user wallet uses a
   * different lock such as JoyID, Passkey, or Omnilock). Appended to the
   * default allowlist (`network.fundingCellDeps` + `expectedTerms.fundingLockScriptCellDeps`).
   * Ignored when `allowedCellDeps` is explicitly supplied.
   */
  counterpartyCellDeps?: readonly CellDep[];
  /**
   * Advanced override that completely replaces the default `transaction.cell_deps`
   * allowlist. Prefer `counterpartyCellDeps` to extend the default allowlist
   * without dropping `network.fundingCellDeps`.
   */
  allowedCellDeps?: readonly CellDep[];
}

export interface VerifiedPlainCkbFunding {
  /** Input outpoints in exact transaction order, ready to return from `FundingWallet.verifyFunding`. */
  inputs: OutPoint[];
  /** Net CKB debited from the user's lock script (inputs minus change). */
  ownDebit: bigint;
  /** Net CKB debited from the counterparty's lock script (inputs minus change). */
  remoteDebit: bigint;
  /** Total on-chain transaction fee (total inputs minus total outputs). */
  fee: bigint;
}

/**
 * Independently verify a plain-CKB external funding transaction against the
 * wallet's authoritative terms, live chain UTXOs, owner separation, channel
 * lock contract, and debit/fee caps.
 *
 * Every external funding wallet (CCC, Passkey, JoyID, hardware signer, server
 * signer) should run this before signing so a malicious or misconfigured LSP
 * cannot drain unrelated cells, divert change, or alter funding terms.
 */
export async function verifyPlainCkbFundingTransaction(
  options: VerifyPlainCkbFundingOptions,
): Promise<VerifiedPlainCkbFunding> {
  const { transaction: tx, terms, expectedTerms, network, counterpartyLock, chain } = options;

  if (!isValidScript(counterpartyLock)) {
    throw new FiberLspError('INVALID_ARGUMENT', 'counterpartyLock must be a valid CKB Script');
  }
  if (sameScript(expectedTerms.fundingLockScript, counterpartyLock)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'fundingLockScript and counterpartyLock must be distinct scripts',
    );
  }

  // 1. Re-verify the complete terms object against the wallet's own expectations.
  verify(
    !terms.udtTypeScript && !expectedTerms.udtTypeScript,
    'Plain CKB funding verification does not support UDT terms',
  );
  verify(
    terms.fundingAmount === expectedTerms.fundingAmount &&
      terms.remoteFundingAmount === expectedTerms.remoteFundingAmount &&
      terms.commitmentDelayEpoch === expectedTerms.commitmentDelayEpoch &&
      terms.commitmentFeeRate === expectedTerms.commitmentFeeRate &&
      terms.fundingFeeRate === expectedTerms.fundingFeeRate &&
      terms.closeFeeRate === expectedTerms.closeFeeRate &&
      terms.maxFundingFee === expectedTerms.maxFundingFee &&
      terms.maxWalletDebit === expectedTerms.maxWalletDebit &&
      terms.tlcExpiryDeltaMs === expectedTerms.tlcExpiryDeltaMs &&
      sameScript(terms.fundingLockScript, expectedTerms.fundingLockScript) &&
      sameScript(terms.shutdownScript, expectedTerms.shutdownScript) &&
      sameCellDepList(terms.fundingLockScriptCellDeps, expectedTerms.fundingLockScriptCellDeps),
    'Stored funding terms differ from this wallet configuration. Use the original amount and funding account to resume.',
  );

  // 2. Verify transaction envelope and cell dependencies.
  verify(
    Boolean(tx) &&
      typeof tx === 'object' &&
      tx.version === '0x0' &&
      Array.isArray(tx.cell_deps) &&
      Array.isArray(tx.header_deps) &&
      tx.header_deps.length === 0 &&
      Array.isArray(tx.inputs) &&
      Array.isArray(tx.outputs) &&
      Array.isArray(tx.outputs_data) &&
      tx.inputs.length > 0 &&
      tx.outputs.length > 0 &&
      tx.outputs.length === tx.outputs_data.length,
    'Malformed or restricted plain CKB funding transaction',
  );

  if (
    options.counterpartyCellDeps !== undefined &&
    (!Array.isArray(options.counterpartyCellDeps) ||
      !options.counterpartyCellDeps.every(isValidCellDep))
  ) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'counterpartyCellDeps must be an array of valid CellDep objects',
    );
  }
  const allowedDeps = options.allowedCellDeps ?? [
    ...network.fundingCellDeps,
    ...(expectedTerms.fundingLockScriptCellDeps ?? []),
    ...(options.counterpartyCellDeps ?? []),
  ];
  verify(
    tx.cell_deps.every(
      (dep) => isValidCellDep(dep) && allowedDeps.some((allowed) => sameCellDep(dep, allowed)),
    ),
    'Funding transaction references unapproved cell dependencies',
  );

  // 3. Verify every input is unique, unrestricted, live, plain CKB, and owned by user or LSP.
  const seen = new Set<string>();
  let totalInputs = 0n;
  let ownDebit = 0n;
  let remoteDebit = 0n;

  for (const input of tx.inputs) {
    verify(
      Boolean(input?.previous_output) &&
        typeof input.previous_output.tx_hash === 'string' &&
        HEX_32_BYTES.test(input.previous_output.tx_hash),
      'Malformed funding input outpoint',
    );
    const inputIndex = parseHexBigInt(
      input.previous_output.index,
      'input.previous_output.index',
      'VERIFICATION',
    );
    const key = `${input.previous_output.tx_hash.toLowerCase()}:${inputIndex}`;
    verify(!seen.has(key), 'Duplicate funding input');
    seen.add(key);

    const since = parseHexBigInt(input.since, 'input.since', 'VERIFICATION');
    verify(since === 0n, 'Funding input has a non-zero since restriction');

    const cell = await chain.getLiveCell(input.previous_output, network);
    verify(
      cell && !cell.output.type && cell.data === '0x',
      'Funding requires live, plain CKB cells',
    );
    const capacity = parseHexBigInt(cell.output.capacity, 'input cell capacity', 'VERIFICATION');
    totalInputs += capacity;
    if (sameScript(cell.output.lock, expectedTerms.fundingLockScript)) {
      ownDebit += capacity;
    } else if (sameScript(cell.output.lock, counterpartyLock)) {
      remoteDebit += capacity;
    } else {
      throw new FiberLspError('VERIFICATION', 'Unknown funding input owner');
    }
  }

  // 4. Verify the channel funding output (outputs[0]) and all change outputs.
  const [channelOutput, ...changeOutputs] = tx.outputs;
  verify(
    channelOutput !== undefined && isValidScript(channelOutput.lock),
    'Invalid channel output',
  );
  verify(
    channelOutput.lock.code_hash === network.fundingLock.code_hash &&
      channelOutput.lock.hash_type === network.fundingLock.hash_type &&
      HEX_20_BYTES.test(channelOutput.lock.args),
    'Funding output uses an unexpected channel contract',
  );
  const channelCapacity = parseHexBigInt(
    channelOutput.capacity,
    'channel output capacity',
    'VERIFICATION',
  );
  verify(
    channelCapacity === expectedTerms.fundingAmount + expectedTerms.remoteFundingAmount,
    'Funding output capacity does not match combined contributions',
  );
  verify(
    tx.outputs.every((output) => Boolean(output) && !output.type) &&
      tx.outputs_data.every((data) => data === '0x'),
    'Funding outputs must be plain CKB',
  );

  let totalOutputs = channelCapacity;
  for (const output of changeOutputs) {
    verify(isValidScript(output.lock), 'Invalid change output lock script');
    const capacity = parseHexBigInt(output.capacity, 'change output capacity', 'VERIFICATION');
    totalOutputs += capacity;
    if (sameScript(output.lock, expectedTerms.fundingLockScript)) {
      ownDebit -= capacity;
    } else if (sameScript(output.lock, counterpartyLock)) {
      remoteDebit -= capacity;
    } else {
      throw new FiberLspError('VERIFICATION', 'Unknown funding change recipient');
    }
  }

  // 5. Verify fee cap and net debit bounds for both parties.
  verify(totalInputs >= totalOutputs, 'Funding outputs exceed total input capacity');
  const fee = totalInputs - totalOutputs;
  verify(fee <= expectedTerms.maxFundingFee, 'Funding transaction fee exceeds maxFundingFee');
  verify(
    ownDebit >= expectedTerms.fundingAmount &&
      ownDebit <= expectedTerms.maxWalletDebit &&
      remoteDebit >= expectedTerms.remoteFundingAmount,
    'Wallet debit or LSP contribution is outside the approved terms',
  );

  return {
    inputs: tx.inputs.map((input) => structuredClone(input.previous_output)),
    ownDebit,
    remoteDebit,
    fee,
  };
}

export interface PlainCkbFundingWalletOptions extends PlainCkbFundingTermsOptions {
  /** LSP node's funding lock script (from `fetchLspFundingPolicy`). */
  counterpartyLock: Script;
  /** Independently trusted CKB chain provider for live cell verification. */
  chain: Pick<ChainProvider, 'getLiveCell'>;
  /**
   * Optional storage lock guard (e.g. `BrowserStorage` or `FileStorage`).
   * When supplied, verification and signing fail if the storage locks or its
   * `lockVersion` advances at any point between review and signature completion.
   */
  storage?: Pick<Storage, 'isLocked' | 'lockVersion'>;
  /**
   * Additional cell deps required to unlock the LSP counterparty's inputs
   * (needed when the user wallet uses a non-default lock like JoyID, Passkey,
   * or Omnilock while the LSP funds from secp256k1). Appended to the default
   * allowlist.
   */
  counterpartyCellDeps?: readonly CellDep[];
  /**
   * Advanced override that completely replaces the default `transaction.cell_deps`
   * allowlist. Prefer `counterpartyCellDeps` unless you want to restrict deps strictly.
   */
  allowedCellDeps?: readonly CellDep[];
  /**
   * Sign only wallet-owned inputs of an already-verified funding transaction.
   * Must return the transaction with updated `witnesses` and an unmodified raw body.
   */
  sign: (
    transaction: Transaction,
    context: { terms: FundingTerms; network: NetworkConfig },
  ) => Promise<Transaction>;
}

/**
 * Signer-agnostic plain-CKB `FundingWallet` with full UTXO verification,
 * single-use approval binding, optional storage lock guards, and post-sign
 * raw-transaction integrity checks.
 *
 * Works with any signer (`@ckb-ccc/core`, JoyID, Passkey, hardware wallets, or
 * server-side keys) without pulling wallet libraries into `@fiber-pay/lsp`.
 */
export function createPlainCkbFundingWallet(options: PlainCkbFundingWalletOptions): FundingWallet {
  const expectedTerms = buildPlainCkbFundingTerms(options);
  if (!isValidScript(options.counterpartyLock)) {
    throw new FiberLspError('INVALID_ARGUMENT', 'counterpartyLock must be a valid CKB Script');
  }
  if (sameScript(expectedTerms.fundingLockScript, options.counterpartyLock)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'fundingLockScript and counterpartyLock must be distinct scripts',
    );
  }
  if (
    options.counterpartyCellDeps !== undefined &&
    (!Array.isArray(options.counterpartyCellDeps) ||
      !options.counterpartyCellDeps.every(isValidCellDep))
  ) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'counterpartyCellDeps must be an array of valid CellDep objects',
    );
  }
  const counterpartyLock = structuredClone(options.counterpartyLock);
  const counterpartyCellDeps = options.counterpartyCellDeps
    ? structuredClone([...options.counterpartyCellDeps])
    : undefined;
  const { chain, storage, allowedCellDeps, sign } = options;

  let approvalSeq = 0;
  let approved:
    | {
        txCanonical: string;
        network: NetworkConfig;
        lockVersion?: number;
      }
    | undefined;

  return {
    async getFundingTerms(): Promise<FundingTerms> {
      return structuredClone(expectedTerms);
    },

    async verifyFunding(tx, savedTerms, network): Promise<OutPoint[]> {
      const seq = ++approvalSeq;
      const lockVersion = storage?.lockVersion;
      approved = undefined;

      if (storage) {
        verify(!storage.isLocked(), 'Wallet is locked');
      }

      // Snapshot the transaction up front so caller mutations during async
      // getLiveCell calls cannot desync verification from the approved digest.
      const snapshot = structuredClone(tx);
      const networkSnapshot = structuredClone(network);

      const result = await verifyPlainCkbFundingTransaction({
        transaction: snapshot,
        terms: savedTerms,
        expectedTerms,
        network: networkSnapshot,
        counterpartyLock,
        chain,
        counterpartyCellDeps,
        allowedCellDeps,
      });

      if (storage) {
        verify(
          !storage.isLocked() && storage.lockVersion === lockVersion,
          'Wallet locked during funding review',
        );
      }
      verify(seq === approvalSeq, 'Funding review superseded by a newer verification');

      approved = {
        txCanonical: rawTransactionCanonical(snapshot),
        network: networkSnapshot,
        lockVersion,
      };
      return result.inputs;
    },

    async signFundingTransaction(tx): Promise<Transaction> {
      const approval = approved;
      approved = undefined;
      approvalSeq++;

      const snapshot = structuredClone(tx);
      const incomingCanonical = rawTransactionCanonical(snapshot);
      verify(
        approval !== undefined && approval.txCanonical === incomingCanonical,
        'Funding transaction is no longer approved',
      );
      if (storage) {
        verify(
          !storage.isLocked() && storage.lockVersion === approval.lockVersion,
          'Wallet locked before funding signature',
        );
      }

      const signed = await sign(structuredClone(snapshot), {
        terms: structuredClone(expectedTerms),
        network: structuredClone(approval.network),
      });

      if (storage) {
        verify(
          !storage.isLocked() && storage.lockVersion === approval.lockVersion,
          'Wallet locked during funding signature',
        );
      }
      verify(
        rawTransactionCanonical(signed) === incomingCanonical,
        'Signer altered raw funding transaction fields',
      );

      return signed;
    },
  };
}
