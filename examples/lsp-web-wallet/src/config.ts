import type { FiberLspConfigJson, LspFundingPolicyJson } from '@fiber-pay/lsp';

export interface WalletConfig {
  lsp: FiberLspConfigJson;
  confirmationTimeoutMs: number;
  funding: LspFundingPolicyJson | null;
}
