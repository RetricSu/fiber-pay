import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers } from '@ckb-ccc/core/advanced';
import {
  type BrowserStorage,
  type ChainProvider,
  FiberLspError,
  type FundingTerms,
  type FundingWallet,
  type Hex,
  type Script,
  type Transaction,
} from '@fiber-pay/lsp';
import type { WalletConfig } from './config.js';

// Separate from the tenant root. The reserved 32-byte ID satisfies BrowserStorage's root-key API.
const FUNDING_KEY_ID = '0402e0f7f47af08c84f15beac489d8e6cf0f97ff71ecd50da9139c467f78624c';
const MAX_FEE = 100_000_000n;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

function sameScript(left: Script, right: Script) {
  return (
    left.code_hash === right.code_hash &&
    left.hash_type === right.hash_type &&
    left.args === right.args
  );
}

function verify(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new FiberLspError('VERIFICATION', detail);
}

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
  funding: NonNullable<WalletConfig['funding']>,
) {
  const rpcUrl = new URL('/api/ckb', location.origin).href;
  const client = new ccc.ClientPublicTestnet({ url: rpcUrl, fallbacks: [] });
  const genesis = await client.getBlockByNumber(0);
  const type = genesis?.transactions[0]?.outputs[1]?.type;
  const depTx = genesis?.transactions[1];
  const knownLock = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  verify(
    type?.hash() === knownLock.codeHash && depTx,
    'CKB genesis does not contain the expected secp256k1 funding lock',
  );
  const key = await fundingKey(storage);
  let lock: ccc.Script;
  try {
    const signer = new ccc.SignerCkbPrivateKey(client, key);
    lock = ccc.Script.from({ ...knownLock, args: ccc.hashCkb(signer.publicKey).slice(0, 42) });
  } finally {
    key.fill(0);
  }
  const lockScript = JsonRpcTransformers.scriptFrom(lock);
  const fundingDep = {
    out_point: { tx_hash: depTx.hash(), index: '0x0' },
    dep_type: 'dep_group',
  } as const;

  class LocalSigner extends ccc.SignerCkbPrivateKey {
    override getRelatedScripts() {
      return Promise.resolve([{ script: lock, cellDeps: [] }]);
    }
  }

  const remoteAmount = BigInt(funding.contribution);

  function wallet(amount: bigint): FundingWallet {
    if (amount <= 0n || amount < BigInt(funding.minimum) || amount + remoteAmount > MAX_U64) {
      throw new Error('Choose a funding amount within the LSP limits');
    }
    const terms: FundingTerms = {
      fundingAmount: amount,
      remoteFundingAmount: remoteAmount,
      fundingLockScript: lockScript,
      shutdownScript: lockScript,
      fundingLockScriptCellDeps: [fundingDep],
      commitmentDelayEpoch: 1099511627777n, // CKB EpochNumberWithFraction(1, 0, 1)
      commitmentFeeRate: 1000n,
      fundingFeeRate: 1000n,
      closeFeeRate: 1000n,
      maxFundingFee: MAX_FEE,
      maxWalletDebit: amount + MAX_FEE,
    };
    let approved: { transaction: string; lockVersion: number } | undefined;

    return {
      getFundingTerms: async () => terms,
      async verifyFunding(tx, saved, network) {
        const lockVersion = storage.lockVersion;
        approved = undefined;
        verify(
          saved.fundingAmount === terms.fundingAmount &&
            saved.remoteFundingAmount === remoteAmount &&
            saved.maxFundingFee === MAX_FEE &&
            saved.maxWalletDebit === terms.maxWalletDebit &&
            saved.commitmentDelayEpoch === terms.commitmentDelayEpoch &&
            saved.fundingFeeRate === terms.fundingFeeRate &&
            saved.commitmentFeeRate === terms.commitmentFeeRate &&
            saved.closeFeeRate === terms.closeFeeRate &&
            !saved.udtTypeScript &&
            sameScript(saved.fundingLockScript, lockScript) &&
            sameScript(saved.shutdownScript, lockScript),
          'Stored funding terms differ. Use the original amount and funding account to resume.',
        );
        verify(
          tx.inputs.length > 0 &&
            tx.outputs.length > 0 &&
            tx.outputs.length === tx.outputs_data.length,
          'Malformed funding transaction',
        );
        // The SDK verifies the commitment, raw transaction constraints, amounts, fees and input list.
        // This wallet additionally pins both owners and checks their change outputs and live inputs.
        let ownDebit = 0n;
        let remoteDebit = 0n;
        for (const { previous_output } of tx.inputs) {
          const cell = await chain.getLiveCell(previous_output, network);
          verify(
            cell && !cell.output.type && cell.data === '0x',
            'Funding requires live, plain CKB cells',
          );
          if (sameScript(cell.output.lock, lockScript)) ownDebit += BigInt(cell.output.capacity);
          else if (sameScript(cell.output.lock, funding.counterpartyLock))
            remoteDebit += BigInt(cell.output.capacity);
          else throw new FiberLspError('VERIFICATION', 'Unknown funding input owner');
        }
        const [channelOutput, ...change] = tx.outputs;
        verify(
          channelOutput.lock.code_hash === network.fundingLock.code_hash &&
            channelOutput.lock.hash_type === network.fundingLock.hash_type,
          'Funding output uses an unexpected channel contract',
        );
        verify(
          tx.outputs.every((output) => !output.type) &&
            tx.outputs_data.every((data) => data === '0x'),
          'Funding outputs must be plain CKB',
        );
        for (const output of change) {
          if (sameScript(output.lock, lockScript)) ownDebit -= BigInt(output.capacity);
          else if (sameScript(output.lock, funding.counterpartyLock))
            remoteDebit -= BigInt(output.capacity);
          else throw new FiberLspError('VERIFICATION', 'Unknown funding change recipient');
        }
        verify(
          ownDebit >= amount && ownDebit <= terms.maxWalletDebit && remoteDebit >= remoteAmount,
          'Wallet debit or LSP contribution is outside the approved terms',
        );
        verify(
          !storage.isLocked() && lockVersion === storage.lockVersion,
          'Wallet locked during funding review',
        );
        approved = { transaction: JSON.stringify(tx), lockVersion };
        return tx.inputs.map(({ previous_output }) => previous_output);
      },
      async signFundingTransaction(tx): Promise<Transaction> {
        const approval = approved;
        approved = undefined;
        verify(
          approval?.transaction === JSON.stringify(tx) &&
            approval.lockVersion === storage.lockVersion &&
            !storage.isLocked(),
          'Funding transaction is no longer approved',
        );
        const signingKey = await storage.getRootKey(FUNDING_KEY_ID);
        try {
          const signer = new LocalSigner(client, signingKey);
          verify(
            ccc.hashCkb(signer.publicKey).slice(0, 42) === lockScript.args,
            'Funding key does not match the wallet',
          );
          const cccTx = JsonRpcTransformers.transactionTo({
            ...tx,
            outputs: tx.outputs.map((output) => ({ ...output, type: output.type ?? undefined })),
          });
          await cccTx.prepareSighashAllWitness(lock, 65, client);
          const signed = await signer.signOnlyTransaction(cccTx);
          verify(
            approval.lockVersion === storage.lockVersion && !storage.isLocked(),
            'Wallet locked during funding signature',
          );
          return { ...tx, witnesses: signed.witnesses as Hex[] };
        } finally {
          signingKey.fill(0);
        }
      },
    };
  }

  return { address: ccc.Address.fromScript(lock, client).toString(), wallet };
}
