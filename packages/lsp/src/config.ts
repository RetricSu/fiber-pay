import type { FiberLspConfig } from 'fiber-lsp-sdk';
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

/** Parse a JSON-delivered LSP config, reviving the bigint fee field. */
export function parseFiberLspConfig(json: FiberLspConfigJson): FiberLspConfig {
  const fee = json.network?.minimumShutdownFee;
  if (typeof fee !== 'string' || !/^0x[0-9a-fA-F]+$/.test(fee)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'network.minimumShutdownFee must be a hex string like "0x3e8"',
    );
  }
  return {
    ...json,
    network: { ...json.network, minimumShutdownFee: BigInt(fee) },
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
