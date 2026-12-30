import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers } from '@ckb-ccc/core/advanced';
import {
  type BrowserStorage,
  type ChainProvider,
  createPlainCkbFundingWallet,
  FiberLspError,
  type FundingWallet,
  type Hex,
  type LspFundingPolicyJson,
  parseLspFundingPolicy,
  resolveSecp256k1FundingDep,
} from '@fiber-pay/lsp';

// Separate from the tenant root. The reserved 32-byte ID satisfies BrowserStorage's root-key API.
const FUNDING_KEY_ID = '0402e0f7f47af08c84f15beac489d8e6cf0f97ff71ecd50da9139c467f78624c';

async function fundingKey(storage: BrowserStorage): Promise<Uint8Array> {
  return storage.withLock('web-wallet/funding-key', async () => {
    try {
      return await storage.getRootKey(FUNDING_KEY_ID);
    } catch (error) {
      if (!(error instanceof FiberLspError) || error.code !== 'NOT_FOUND') throw error;
      const key = crypto.getRandomValues(new Uint8Array(32));
      try {
        await storage.commit([], [{ tenantId: FUNDING_KEY_ID, key }]);
        return key;
      } catch (failure) {
        key.fill(0);
        throw failure;
      }
    }
  });
}

export async function createFundingAccount(
  storage: BrowserStorage,
  chain: ChainProvider,
  fundingJson: LspFundingPolicyJson,
) {
  const policy = parseLspFundingPolicy(fundingJson);
  const rpcUrl = new URL('/api/ckb', location.origin).href;
  const client = new ccc.ClientPublicTestnet({ url: rpcUrl, fallbacks: [] });
  const knownLock = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  const { cellDep: fundingDep } = await resolveSecp256k1FundingDep({
    ckbRpcUrl: rpcUrl,
    verifyGenesisLockType: (script) => JsonRpcTransformers.scriptTo(script).hash() === knownLock.codeHash,
  });

  const key = await fundingKey(storage);
  let lock: ccc.Script;
  try {
    const signer = new ccc.SignerCkbPrivateKey(client, key);
    lock = ccc.Script.from({ ...knownLock, args: ccc.hashCkb(signer.publicKey).slice(0, 42) });
  } finally {
    key.fill(0);
  }
  const lockScript = JsonRpcTransformers.scriptFrom(lock);

  class LocalSigner extends ccc.SignerCkbPrivateKey {
    override getRelatedScripts() {
      return Promise.resolve([{ script: lock, cellDeps: [] }]);
    }
  }

  function wallet(amount: bigint): FundingWallet {
    return createPlainCkbFundingWallet({
      fundingAmount: amount,
      remoteFundingAmount: policy.remoteFundingAmount,
      minimumFundingAmount: policy.minimumFundingAmount,
      fundingLockScript: lockScript,
      fundingLockScriptCellDeps: [fundingDep],
      counterpartyLock: policy.counterpartyLock,
      chain,
      storage,
      sign: async (tx) => {
        const signingKey = await storage.getRootKey(FUNDING_KEY_ID);
        try {
          const signer = new LocalSigner(client, signingKey);
          if (ccc.hashCkb(signer.publicKey).slice(0, 42) !== lockScript.args) {
            throw new FiberLspError('VERIFICATION', 'Funding key does not match the wallet');
          }
          const cccTx = JsonRpcTransformers.transactionTo({
            ...tx,
            outputs: tx.outputs.map((output) => ({ ...output, type: output.type ?? undefined })),
          });
          await cccTx.prepareSighashAllWitness(lock, 65, client);
          const signed = await signer.signOnlyTransaction(cccTx);
          return { ...tx, witnesses: signed.witnesses as Hex[] };
        } finally {
          signingKey.fill(0);
        }
      },
    });
  }

  return { address: ccc.Address.fromScript(lock, client).toString(), wallet };
}
