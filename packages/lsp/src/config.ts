import type { FiberLspConfig, Script } from 'fiber-lsp-sdk';
import { FiberLspError } from 'fiber-lsp-sdk';

/**
 * JSON-safe shape of `FiberLspConfig`: identical except `minimumShutdownFee`
 * is a hex string, because JSON cannot carry the bigint the SDK requires.
 * This is the shape LSP operators publish and the shape apps keep in env
 * files — the upstream example re-implements this conversion inline.
 */
export interface FiberLspConfigJson extends Omit<FiberLspConfig, 'network'> {
  network: Omit<FiberLspConfig['network'], 'minimumShutdownFee'> & {
    minimumShutdownFee: string;
  };
}

const VALID_CURRENCIES = new Set(['Fibb', 'Fibt', 'Fibd']);
const VALID_HASH_TYPES = new Set(['data', 'type', 'data1', 'data2']);
const HEX_32_BYTES = /^0x[0-9a-f]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-f]{2})*$/;
const COMPRESSED_PUBKEY = /^(02|03)[0-9a-f]{64}$/;

function assertContractScript(value: unknown, field: string): asserts value is Script {
  if (!value || typeof value !== 'object') {
    throw new FiberLspError('INVALID_ARGUMENT', `${field} must be a CKB Script object`);
  }
  const script = value as Partial<Script>;
  if (typeof script.code_hash !== 'string' || !HEX_32_BYTES.test(script.code_hash)) {
    throw new FiberLspError('INVALID_ARGUMENT', `${field}.code_hash must be a 32-byte hex string`);
  }
  if (typeof script.hash_type !== 'string' || !VALID_HASH_TYPES.has(script.hash_type)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      `${field}.hash_type must be one of data, type, data1, data2`,
    );
  }
  if (typeof script.args !== 'string' || !HEX_BYTES.test(script.args)) {
    throw new FiberLspError('INVALID_ARGUMENT', `${field}.args must be an even-length hex string`);
  }
  if (script.args !== '0x') {
    throw new FiberLspError('INVALID_ARGUMENT', `${field}.args must be "0x" for contract scripts`);
  }
}

/**
 * Parse and validate a JSON-delivered LSP config, reviving the bigint fee field.
 * Front-loads structural checks so malformed configs fail immediately with a
 * clear `INVALID_ARGUMENT` error instead of deep inside the WASM signer.
 */
export function parseFiberLspConfig(json: FiberLspConfigJson): FiberLspConfig {
  if (!json || typeof json !== 'object') {
    throw new FiberLspError('INVALID_ARGUMENT', 'LSP config must be an object');
  }

  let rpcUrl: URL;
  try {
    rpcUrl = new URL(json.rpcUrl);
  } catch {
    throw new FiberLspError('INVALID_ARGUMENT', 'rpcUrl must be a valid http(s) URL');
  }
  if (
    (rpcUrl.protocol !== 'http:' && rpcUrl.protocol !== 'https:') ||
    rpcUrl.username ||
    rpcUrl.password
  ) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'rpcUrl must use http: or https: without embedded credentials',
    );
  }

  if (json.wsUrl !== undefined) {
    let wsUrl: URL;
    try {
      wsUrl = new URL(json.wsUrl);
    } catch {
      throw new FiberLspError('INVALID_ARGUMENT', 'wsUrl must be a valid ws(s) URL');
    }
    if (
      (wsUrl.protocol !== 'ws:' && wsUrl.protocol !== 'wss:') ||
      wsUrl.username ||
      wsUrl.password ||
      wsUrl.searchParams.has('token')
    ) {
      throw new FiberLspError(
        'INVALID_ARGUMENT',
        'wsUrl must use ws: or wss: without embedded credentials or token query parameters',
      );
    }
  }

  if (typeof json.nodePublicKey !== 'string' || !COMPRESSED_PUBKEY.test(json.nodePublicKey)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'nodePublicKey must be a 33-byte compressed secp256k1 hex public key',
    );
  }

  const network = json.network;
  if (!network || typeof network !== 'object') {
    throw new FiberLspError('INVALID_ARGUMENT', 'network configuration is required');
  }
  if (!VALID_CURRENCIES.has(network.currency)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'network.currency must be one of "Fibb", "Fibt", or "Fibd"',
    );
  }
  assertContractScript(network.fundingLock, 'network.fundingLock');
  assertContractScript(network.commitmentLock, 'network.commitmentLock');

  if (!Number.isSafeInteger(network.epochDurationMs) || network.epochDurationMs <= 0) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'network.epochDurationMs must be a positive safe integer',
    );
  }
  if (!Number.isSafeInteger(network.commitmentCellDeps) || network.commitmentCellDeps <= 0) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'network.commitmentCellDeps must be a positive safe integer',
    );
  }
  if (!Array.isArray(network.fundingCellDeps)) {
    throw new FiberLspError('INVALID_ARGUMENT', 'network.fundingCellDeps must be an array');
  }

  const fee = network.minimumShutdownFee;
  if (typeof fee !== 'string' || !/^0x[0-9a-fA-F]+$/.test(fee)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'network.minimumShutdownFee must be a hex string like "0x3e8"',
    );
  }
  const minimumShutdownFee = BigInt(fee);
  if (minimumShutdownFee > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'network.minimumShutdownFee exceeds Number.MAX_SAFE_INTEGER',
    );
  }

  for (const [key, value] of [
    ['minTlcExpiryDeltaMs', network.minTlcExpiryDeltaMs],
    ['tlcExpiryLimitMs', network.tlcExpiryLimitMs],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 1)) {
      throw new FiberLspError(
        'INVALID_ARGUMENT',
        `network.${key} must be an integer greater than 1`,
      );
    }
  }

  return {
    ...json,
    network: { ...network, minimumShutdownFee },
  };
}

/** Serialize an LSP config for JSON transport/storage (bigint → hex). */
export function toFiberLspConfigJson(config: FiberLspConfig): FiberLspConfigJson {
  return {
    ...config,
    network: {
      ...config.network,
      minimumShutdownFee: `0x${config.network.minimumShutdownFee.toString(16)}`,
    },
  };
}
