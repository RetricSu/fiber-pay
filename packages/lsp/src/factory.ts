import { type FiberLspOptions, fiberlsp } from 'fiber-lsp-sdk';
import { LSP_TARGET } from './index.js';

export interface CreateFiberLspOptions extends FiberLspOptions {
  /** Suppress the one-time experimental warning. */
  quiet?: boolean;
}

let warned = false;

/**
 * Create a `fiberlsp` manager instance.
 *
 * Behaves exactly like `new fiberlsp(options)` and additionally emits a
 * one-time warning that Hosted LSP support targets an fnn release candidate
 * and must not be used with mainnet funds. Pass `quiet: true` to opt out
 * (e.g. once you have surfaced the warning in your own UI).
 */
export function createFiberLsp(options: CreateFiberLspOptions): fiberlsp {
  const { quiet = false, ...rest } = options;
  if (!quiet && !warned) {
    warned = true;
    console.warn(
      `[@fiber-pay/lsp] Experimental: Hosted LSP targets fnn ${LSP_TARGET.fnn} ` +
        `(${LSP_TARGET.networks.join('/')}) and is not mainnet-ready. ` +
        'APIs may change without notice while upstream is in release candidate.',
    );
  }
  return new fiberlsp(rest);
}
