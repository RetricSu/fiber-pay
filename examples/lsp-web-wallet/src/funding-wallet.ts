import type { BrowserStorage, ChainProvider, LspFundingPolicyJson } from '@fiber-pay/lsp';
import { createCccStorageFundingAccount } from '@fiber-pay/lsp/ccc';

export async function createFundingAccount(
  storage: BrowserStorage,
  chain: ChainProvider,
  policy: LspFundingPolicyJson,
) {
  const account = await createCccStorageFundingAccount({
    storage,
    chain,
    ckbRpcUrl: new URL('/api/ckb', location.origin).href,
    policy,
  });
  return { address: account.address, wallet: account.createWallet };
}
