import type {
  Cell,
  CellDep,
  ChainProvider,
  Hex,
  NetworkConfig,
  OutPoint,
  Script,
  Storage,
  Transaction,
} from 'fiber-lsp-sdk';
import { describe, expect, it, vi } from 'vitest';
import { SHANNONS_PER_CKB } from '../src/amounts.js';
import {
  buildPlainCkbFundingTerms,
  createPlainCkbFundingWallet,
  fetchLspFundingPolicy,
  parseLspFundingPolicy,
  resolveSecp256k1FundingDep,
  sameScript,
  toLspFundingPolicyJson,
  verifyPlainCkbFundingTransaction,
} from '../src/funding.js';
import { startMockLspNode } from '../src/testing/mock-lsp-node.js';

const USER_LOCK: Script = {
  code_hash: `0x${'9b'.repeat(32)}`,
  hash_type: 'type',
  args: `0x${'11'.repeat(20)}`,
};
const LSP_LOCK: Script = {
  code_hash: `0x${'9b'.repeat(32)}`,
  hash_type: 'type',
  args: `0x${'22'.repeat(20)}`,
};
const ATTACKER_LOCK: Script = {
  code_hash: `0x${'9b'.repeat(32)}`,
  hash_type: 'type',
  args: `0x${'ff'.repeat(20)}`,
};
const FUNDING_CONTRACT_LOCK: Script = {
  code_hash: `0x${'5e'.repeat(32)}`,
  hash_type: 'type',
  args: '0x',
};
const DEFAULT_DEP: CellDep = {
  out_point: { tx_hash: `0x${'aa'.repeat(32)}`, index: '0x0' },
  dep_type: 'dep_group',
};
const NETWORK: NetworkConfig = {
  currency: 'Fibd',
  fundingLock: FUNDING_CONTRACT_LOCK,
  commitmentLock: { code_hash: `0x${'6e'.repeat(32)}`, hash_type: 'type', args: '0x' },
  commitmentCellDeps: 1,
  epochDurationMs: 4000,
  minimumShutdownFee: 1000n,
  fundingCellDeps: [],
};

const USER_IN: OutPoint = { tx_hash: `0x${'01'.repeat(32)}`, index: '0x0' };
const LSP_IN: OutPoint = { tx_hash: `0x${'02'.repeat(32)}`, index: '0x0' };

const hex = (value: bigint): Hex => `0x${value.toString(16)}`;

function makeFixture() {
  const fundingAmount = 1000n * SHANNONS_PER_CKB;
  const remoteFundingAmount = 1000n * SHANNONS_PER_CKB;
  const fee = 100_000n;
  const userInputCap = 1500n * SHANNONS_PER_CKB;
  const lspInputCap = 1200n * SHANNONS_PER_CKB;

  const expectedTerms = buildPlainCkbFundingTerms({
    fundingAmount,
    remoteFundingAmount,
    minimumFundingAmount: 500n * SHANNONS_PER_CKB,
    fundingLockScript: USER_LOCK,
    fundingLockScriptCellDeps: [DEFAULT_DEP],
  });

  const liveCells = new Map<string, Cell>([
    [
      `${USER_IN.tx_hash}:${BigInt(USER_IN.index)}`,
      { output: { capacity: hex(userInputCap), lock: USER_LOCK, type: null }, data: '0x' },
    ],
    [
      `${LSP_IN.tx_hash}:${BigInt(LSP_IN.index)}`,
      { output: { capacity: hex(lspInputCap), lock: LSP_LOCK, type: null }, data: '0x' },
    ],
  ]);

  const chain: Pick<ChainProvider, 'getLiveCell'> = {
    async getLiveCell(outPoint) {
      return liveCells.get(`${outPoint.tx_hash}:${BigInt(outPoint.index)}`) ?? null;
    },
  };

  const tx: Transaction = {
    version: '0x0',
    cell_deps: [DEFAULT_DEP],
    header_deps: [],
    inputs: [
      { since: '0x0', previous_output: USER_IN },
      { since: '0x0', previous_output: LSP_IN },
    ],
    outputs: [
      {
        capacity: hex(fundingAmount + remoteFundingAmount),
        lock: { ...FUNDING_CONTRACT_LOCK, args: `0x${'ab'.repeat(20)}` },
        type: null,
      },
      {
        capacity: hex(userInputCap - fundingAmount - fee),
        lock: USER_LOCK,
        type: null,
      },
      {
        capacity: hex(lspInputCap - remoteFundingAmount),
        lock: LSP_LOCK,
        type: null,
      },
    ],
    outputs_data: ['0x', '0x', '0x'],
    witnesses: ['0x', '0x'],
  };

  return { expectedTerms, chain, tx, liveCells, fee, fundingAmount, remoteFundingAmount };
}

describe('buildPlainCkbFundingTerms / sameScript', () => {
  it('validates funding amounts and scripts', () => {
    expect(sameScript(USER_LOCK, { ...USER_LOCK })).toBe(true);
    expect(sameScript(USER_LOCK, LSP_LOCK)).toBe(false);
    expect(() =>
      buildPlainCkbFundingTerms({
        fundingAmount: 100n,
        remoteFundingAmount: 100n,
        minimumFundingAmount: 200n,
        fundingLockScript: USER_LOCK,
        fundingLockScriptCellDeps: [DEFAULT_DEP],
      }),
    ).toThrow(/below the LSP minimum/);
    expect(() =>
      buildPlainCkbFundingTerms({
        fundingAmount: 0n,
        remoteFundingAmount: 100n,
        fundingLockScript: USER_LOCK,
        fundingLockScriptCellDeps: [DEFAULT_DEP],
      }),
    ).toThrow(/fundingAmount/);
  });
});

describe('verifyPlainCkbFundingTransaction', () => {
  it('approves a valid dual-funded plain CKB transaction and reports exact debits/fee', async () => {
    const { expectedTerms, chain, tx, fee, fundingAmount, remoteFundingAmount } = makeFixture();
    const verified = await verifyPlainCkbFundingTransaction({
      transaction: tx,
      terms: structuredClone(expectedTerms),
      expectedTerms,
      network: NETWORK,
      counterpartyLock: LSP_LOCK,
      chain,
    });
    expect(verified.inputs).toEqual([USER_IN, LSP_IN]);
    expect(verified.ownDebit).toBe(fundingAmount + fee);
    expect(verified.remoteDebit).toBe(remoteFundingAmount);
    expect(verified.fee).toBe(fee);
  });

  it('rejects tampered terms, bad cell deps, duplicate/restricted inputs, or unknown owners', async () => {
    const base = makeFixture();

    // Tampered terms
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: base.tx,
        terms: { ...base.expectedTerms, maxFundingFee: 2n * SHANNONS_PER_CKB },
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: LSP_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION' });

    // Unapproved cell_dep
    const badDepTx: Transaction = {
      ...base.tx,
      cell_deps: [{ out_point: { tx_hash: `0x${'bb'.repeat(32)}`, index: '0x0' }, dep_type: 'code' }],
    };
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: badDepTx,
        terms: base.expectedTerms,
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: LSP_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION', message: expect.stringContaining('cell dependencies') });

    // Unknown change recipient (LSP diverts user change to attacker)
    const divertedTx = structuredClone(base.tx);
    divertedTx.outputs[1].lock = ATTACKER_LOCK;
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: divertedTx,
        terms: base.expectedTerms,
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: LSP_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION', message: expect.stringContaining('change recipient') });

    // Excessive fee (> maxFundingFee = 1 CKB)
    const highFeeTx = structuredClone(base.tx);
    highFeeTx.outputs[1].capacity = hex(498n * SHANNONS_PER_CKB); // 2 CKB fee
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: highFeeTx,
        terms: base.expectedTerms,
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: LSP_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION', message: expect.stringContaining('maxFundingFee') });

    // Non-zero since
    const sinceTx = structuredClone(base.tx);
    sinceTx.inputs[0].since = '0x1';
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: sinceTx,
        terms: base.expectedTerms,
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: LSP_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION', message: expect.stringContaining('since') });

    // Identical user and counterparty lock rejected
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: base.tx,
        terms: base.expectedTerms,
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: USER_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // Duplicate input with mixed-case tx_hash or exact duplicate must be rejected
    const dupTx = structuredClone(base.tx);
    dupTx.inputs.push({ since: '0x0', previous_output: { tx_hash: USER_IN.tx_hash.toUpperCase() as Hex, index: '0x0' } });
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: dupTx,
        terms: base.expectedTerms,
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: LSP_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION' });

    // Non-hex decimal quantity must fail with VERIFICATION (not raw SyntaxError)
    const nonHexTx = structuredClone(base.tx);
    nonHexTx.inputs[0].since = '0' as Hex;
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: nonHexTx,
        terms: base.expectedTerms,
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: LSP_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION' });
  });

  it('supports distinct user lock deps and counterpartyCellDeps (e.g. JoyID/Passkey + secp256k1 LSP)', async () => {
    const base = makeFixture();
    const lspDep: CellDep = {
      out_point: { tx_hash: `0x${'dd'.repeat(32)}`, index: '0x0' },
      dep_type: 'dep_group',
    };
    const dualDepTx = structuredClone(base.tx);
    dualDepTx.cell_deps = [DEFAULT_DEP, lspDep];

    // Without counterpartyCellDeps, the LSP's distinct dep is rejected.
    await expect(
      verifyPlainCkbFundingTransaction({
        transaction: dualDepTx,
        terms: base.expectedTerms,
        expectedTerms: base.expectedTerms,
        network: NETWORK,
        counterpartyLock: LSP_LOCK,
        chain: base.chain,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION', message: expect.stringContaining('cell dependencies') });

    // With counterpartyCellDeps, both user and counterparty deps are allowed.
    const verified = await verifyPlainCkbFundingTransaction({
      transaction: dualDepTx,
      terms: base.expectedTerms,
      expectedTerms: base.expectedTerms,
      network: NETWORK,
      counterpartyLock: LSP_LOCK,
      chain: base.chain,
      counterpartyCellDeps: [lspDep],
    });
    expect(verified.inputs).toEqual([USER_IN, LSP_IN]);
  });
});

describe('createPlainCkbFundingWallet', () => {
  it('enforces single-use approval, storage lock guards, and raw-tx immutability across signing', async () => {
    const { expectedTerms, chain, tx } = makeFixture();
    const storageState = { locked: false, lockVersion: 1 };
    const storage: Pick<Storage, 'isLocked' | 'lockVersion'> = {
      isLocked: () => storageState.locked,
      get lockVersion() {
        return storageState.lockVersion;
      },
    };
    const sign = vi.fn(async (unsigned: Transaction) => ({
      ...unsigned,
      outputs: unsigned.outputs.map((o) => ({
        capacity: o.capacity,
        lock: { args: o.lock.args, code_hash: o.lock.code_hash, hash_type: o.lock.hash_type },
        type: undefined,
      })),
      witnesses: ['0xsig', '0x'] as Hex[],
    }));

    const wallet = createPlainCkbFundingWallet({
      fundingAmount: expectedTerms.fundingAmount,
      remoteFundingAmount: expectedTerms.remoteFundingAmount,
      fundingLockScript: USER_LOCK,
      fundingLockScriptCellDeps: [DEFAULT_DEP],
      counterpartyLock: LSP_LOCK,
      chain,
      storage,
      sign,
    });

    const terms = await wallet.getFundingTerms(NETWORK);
    const approvedInputs = await wallet.verifyFunding(tx, terms, NETWORK);
    expect(approvedInputs).toEqual([USER_IN, LSP_IN]);

    const signed = await wallet.signFundingTransaction(tx);
    expect(signed.witnesses[0]).toBe('0xsig');

    // Replay without re-verifying must fail.
    await expect(wallet.signFundingTransaction(tx)).rejects.toMatchObject({ code: 'VERIFICATION' });

    // Storage lock between verify and sign must fail.
    await wallet.verifyFunding(tx, terms, NETWORK);
    storageState.lockVersion += 1;
    await expect(wallet.signFundingTransaction(tx)).rejects.toMatchObject({ code: 'VERIFICATION' });

    // TOCTOU: mutating caller tx while getLiveCell is in flight must not bind approval to mutated tx.
    const mutableTx = structuredClone(tx);
    const slowChain: Pick<ChainProvider, 'getLiveCell'> = {
      async getLiveCell(outPoint, net) {
        mutableTx.outputs[1].lock = ATTACKER_LOCK;
        return chain.getLiveCell(outPoint, net);
      },
    };
    const toctouWallet = createPlainCkbFundingWallet({
      fundingAmount: expectedTerms.fundingAmount,
      remoteFundingAmount: expectedTerms.remoteFundingAmount,
      fundingLockScript: USER_LOCK,
      fundingLockScriptCellDeps: [DEFAULT_DEP],
      counterpartyLock: LSP_LOCK,
      chain: slowChain,
      sign,
    });
    await toctouWallet.verifyFunding(mutableTx, terms, NETWORK);
    await expect(toctouWallet.signFundingTransaction(mutableTx)).rejects.toMatchObject({
      code: 'VERIFICATION',
    });

    // Signer tampering with raw tx outputs must fail.
    const tamperingWallet = createPlainCkbFundingWallet({
      fundingAmount: expectedTerms.fundingAmount,
      remoteFundingAmount: expectedTerms.remoteFundingAmount,
      fundingLockScript: USER_LOCK,
      fundingLockScriptCellDeps: [DEFAULT_DEP],
      counterpartyLock: LSP_LOCK,
      chain,
      sign: async (unsigned) => {
        const mutated = structuredClone(unsigned);
        mutated.outputs[1].lock = ATTACKER_LOCK;
        return mutated;
      },
    });
    await tamperingWallet.verifyFunding(tx, terms, NETWORK);
    await expect(tamperingWallet.signFundingTransaction(tx)).rejects.toMatchObject({
      code: 'VERIFICATION',
      message: expect.stringContaining('altered raw funding transaction'),
    });
  });
});

describe('fetchLspFundingPolicy & resolveSecp256k1FundingDep', () => {
  it('fetches policy from mock LSP node and round-trips JSON codec', async () => {
    const node = await startMockLspNode({
      defaultFundingLockScript: LSP_LOCK,
      autoAcceptFundingAmount: '0x174876e800',
      autoAcceptMinFundingAmount: '0xba43b7400',
    });
    try {
      const policy = await fetchLspFundingPolicy({
        rpcUrl: node.url,
        token: node.operatorToken,
      });
      expect(policy.counterpartyLock).toEqual(LSP_LOCK);
      expect(policy.remoteFundingAmount).toBe(1000n * SHANNONS_PER_CKB);
      expect(policy.minimumFundingAmount).toBe(500n * SHANNONS_PER_CKB);
      expect(parseLspFundingPolicy(toLspFundingPolicyJson(policy))).toEqual(policy);
    } finally {
      await node.close();
    }
  });

  it('resolves secp256k1 dep group from genesis block and runs optional type check', async () => {
    const genesisLockType: Script = {
      code_hash: `0x${'00'.repeat(32)}`,
      hash_type: 'type',
      args: `0x${'12'.repeat(32)}`,
    };
    const depTxHash: Hex = `0x${'cc'.repeat(32)}`;
    const mockFetch = (async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          transactions: [
            { outputs: [{ type: null }, { type: genesisLockType }] },
            { hash: depTxHash },
          ],
        },
      })) as typeof fetch;

    const resolved = await resolveSecp256k1FundingDep({
      ckbRpcUrl: 'http://ckb.example',
      fetch: mockFetch,
      verifyGenesisLockType: (script) => sameScript(script, genesisLockType),
    });
    expect(resolved.cellDep).toEqual({
      out_point: { tx_hash: depTxHash, index: '0x0' },
      dep_type: 'dep_group',
    });
    expect(resolved.genesisLockType).toEqual(genesisLockType);

    await expect(
      resolveSecp256k1FundingDep({
        ckbRpcUrl: 'http://ckb.example',
        fetch: mockFetch,
        verifyGenesisLockType: () => false,
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION' });
  });
});
