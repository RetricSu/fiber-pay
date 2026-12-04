import type { FiberLspConfigJson, Hex, Script } from '@fiber-pay/lsp';

export interface WalletConfig {
  lsp: FiberLspConfigJson;
  confirmationTimeoutMs: number;
  funding: {
    counterpartyLock: Script;
    contribution: Hex;
    minimum: Hex;
  } | null;
}
