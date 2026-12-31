import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers } from '@ckb-ccc/core/advanced';
import {
  type Cell,
  type CellDep,
  type ChainProvider,
  type Hex,
  MemoryStorage,
  type NetworkConfig,
  type OutPoint,
  type Script,
  type Transaction,
} from 'fiber-lsp-sdk';
import { describe, expect, it, vi } from 'vitest';
import { SHANNONS_PER_CKB } from '../src/amounts.js';
import {
  createCccPlainCkbFundingWallet,
  createCccSecp256k1FundingWallet,
  createCccStorageFundingAccount,
  resolveCccSecp256k1FundingDep,
  signCccSecp256k1FundingTransaction,
} from '../src/ccc/index.js';
import type { LspFundingPolicy } from '../src/funding.js';

const USER_PRIVKEY = new Uint8Array(32).fill(0x11);
const OTHER_PRIVKEY = new Uint8Array(32).fill(0x22);
const DEP_TX_HASH: Hex = `0x${'aa'.repeat(32)}`;
const USER_IN: OutPoint = { tx_hash: `0x${'01'.repeat(32)}`, index: '0x0' };
const LSP_IN: OutPoint = { tx_hash: `0x${'02'.repeat(32)}`, index: '0x0' };
const FUNDING_CONTRACT_LOCK: Script = {
  code_hash: `0x${'5e'.repeat(32)}`,
  hash_type: 'type',
  args: '0x',
};
const NETWORK: NetworkConfig = {
  currency: 'Fibt',
  fundingLock: FUNDING_CONTRACT_LOCK,
  commitmentLock: { code_hash: `0x${'6e'.repeat(32)}`, hash_type: 'type', args: '0x' },
  commitmentCellDeps: 1,
  epochDurationMs: 4000,
  minimumShutdownFee: 1000n,
  fundingCellDeps: [],
};

const hex = (value: bigint): Hex => `0x${value.toString(16)}`;

function makeOfflineTestnetClient() {
  return new ccc.ClientPublicTestnet({ url: 'http://127.0.0.1:0/unused', fallbacks: [] });
}

async function deriveUserLock(client: ccc.Client, privkey: Uint8Array) {
  const known = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  const signer = new ccc.SignerCkbPrivateKey(client, privkey);
  const lock = ccc.Script.from({
    ...known,
    args: ccc.hashCkb(signer.publicKey).slice(0, 42),
  });
  return { lock, lockScript: JsonRpcTransformers.scriptFrom(lock) as Script, known };
}

function makeGenesisFetch(typeScript: Script): typeof fetch {
  return (async () =>
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: {
        transactions: [
          { outputs: [{ type: null }, { type: typeScript }] },
          { hash: DEP_TX_HASH },
        ],
      },
    })) as typeof fetch;
}

/**
 * Create a CCC client whose `getCellLive` resolves from our in-memory live cell
 * map so `prepareSighashAllWitness` and `signOnlyTransaction` work 100% offline.
 */
function makeClientWithCells(liveCells: Map<string, Cell>) {
  const client = makeOfflineTestnetClient();
  const resolveCell = async (outPointLike: ccc.OutPointLike) => {
    const outPoint = ccc.OutPoint.from(outPointLike);
    const key = `${outPoint.txHash}:${outPoint.index}`;
    const found = liveCells.get(key);
    if (!found) return undefined;
    return ccc.Cell.from({
      outPoint,
      cellOutput: {
        capacity: found.output.capacity,
        lock: JsonRpcTransformers.scriptTo(found.output.lock),
        type: found.output.type ? JsonRpcTransformers.scriptTo(found.output.type) : undefined,
      },
      outputData: found.data,
    });
  };
  vi.spyOn(client, 'getCellLive').mockImplementation(resolveCell);
  vi.spyOn(client, 'getCell').mockImplementation(resolveCell);
  return client;
}

async function makeFixture() {
  const baseClient = makeOfflineTestnetClient();
  const { lockScript: userLock, known } = await deriveUserLock(baseClient, USER_PRIVKEY);
  const { lockScript: lspLock } = await deriveUserLock(baseClient, OTHER_PRIVKEY);
  const fundingDep: CellDep = {
    out_point: { tx_hash: DEP_TX_HASH, index: '0x0' },
    dep_type: 'dep_group',
  };
  const fundingAmount = 1000n * SHANNONS_PER_CKB;
  const remoteFundingAmount = 1000n * SHANNONS_PER_CKB;
  const fee = 100_000n;
  const userInputCap = 1500n * SHANNONS_PER_CKB;
  const lspInputCap = 1200n * SHANNONS_PER_CKB;

  const liveCells = new Map<string, Cell>([
    [
      `${USER_IN.tx_hash}:${BigInt(USER_IN.index)}`,
      { output: { capacity: hex(userInputCap), lock: userLock, type: null }, data: '0x' },
    ],
    [
      `${LSP_IN.tx_hash}:${BigInt(LSP_IN.index)}`,
      { output: { capacity: hex(lspInputCap), lock: lspLock, type: null }, data: '0x' },
    ],
  ]);

  const client = makeClientWithCells(liveCells);
  const chain: Pick<ChainProvider, 'getLiveCell'> = {
    async getLiveCell(outPoint) {
      return liveCells.get(`${outPoint.tx_hash}:${BigInt(outPoint.index)}`) ?? null;
    },
  };
  const policy: LspFundingPolicy = {
    counterpartyLock: lspLock,
    remoteFundingAmount,
    minimumFundingAmount: 500n * SHANNONS_PER_CKB,
  };
  const tx: Transaction = {
    version: '0x0',
    cell_deps: [fundingDep],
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
      { capacity: hex(userInputCap - fundingAmount - fee), lock: userLock, type: null },
      { capacity: hex(lspInputCap - remoteFundingAmount), lock: lspLock, type: null },
    ],
    outputs_data: ['0x', '0x', '0x'],
    witnesses: ['0x', '0x'],
  };

  return { client, chain, userLock, lspLock, known, fundingDep, policy, fundingAmount, tx, liveCells };
}

describe('@fiber-pay/lsp/ccc', () => {
  it('resolveCccSecp256k1FundingDep verifies genesis type script hash against CCC known lock', async () => {
    const client = makeOfflineTestnetClient();
    const known = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
    // Construct a type script whose hash equals known.codeHash by mocking scriptTo().hash() via real script.
    // On testnet, genesis tx[0].outputs[1].type is the TYPE_ID script for Secp256k1Blake160.
    // We can verify mismatch rejects with VERIFICATION and matching mock succeeds.
    const badTypeScript: Script = {
      code_hash: `0x${'00'.repeat(32)}`,
      hash_type: 'type',
      args: `0x${'11'.repeat(32)}`,
    };
    await expect(
      resolveCccSecp256k1FundingDep({
        client,
        ckbRpcUrl: 'http://ckb.example',
        fetch: makeGenesisFetch(badTypeScript),
      }),
    ).rejects.toMatchObject({ code: 'VERIFICATION' });

    const matchingHash = JsonRpcTransformers.scriptTo(badTypeScript).hash();
    vi.spyOn(client, 'getKnownScript').mockResolvedValueOnce({
      ...known,
      codeHash: matchingHash,
    });
    const resolved = await resolveCccSecp256k1FundingDep({
      client,
      ckbRpcUrl: 'http://ckb.example',
      fetch: makeGenesisFetch(badTypeScript),
    });
    expect(resolved.cellDep).toEqual({
      out_point: { tx_hash: DEP_TX_HASH, index: '0x0' },
      dep_type: 'dep_group',
    });
  });

  it('signCccSecp256k1FundingTransaction signs only user inputs and rejects mismatched key', async () => {
    const { client, userLock, tx } = await makeFixture();

    const signed = await signCccSecp256k1FundingTransaction({
      transaction: tx,
      client,
      lockScript: userLock,
      privateKey: USER_PRIVKEY,
    });
    expect(signed.witnesses[0]).not.toBe('0x');
    expect(signed.witnesses[0].length).toBeGreaterThan(130);
    // Counterparty witness must remain untouched.
    expect(signed.witnesses[1]).toBe('0x');
    expect(signed.cell_deps).toEqual(tx.cell_deps);

    await expect(
      signCccSecp256k1FundingTransaction({
        transaction: tx,
        client,
        lockScript: userLock,
        privateKey: OTHER_PRIVKEY,
      }),
    ).rejects.toMatchObject({ code: 'AUTH' });
  });

  it('createCccSecp256k1FundingWallet verifies, signs, and zeroes Uint8Array key in finally', async () => {
    const { client, chain, userLock, fundingDep, policy, fundingAmount, tx } = await makeFixture();
    let lastKeyRef: Uint8Array | undefined;

    const wallet = createCccSecp256k1FundingWallet({
      client,
      lockScript: userLock,
      fundingLockScriptCellDeps: [fundingDep],
      policy,
      fundingAmount,
      chain,
      getPrivateKey: () => {
        lastKeyRef = new Uint8Array(USER_PRIVKEY);
        return lastKeyRef;
      },
    });

    const terms = await wallet.getFundingTerms(NETWORK);
    await expect(wallet.verifyFunding(tx, terms, NETWORK)).resolves.toEqual([USER_IN, LSP_IN]);
    const signed = await wallet.signFundingTransaction(tx);
    expect(signed.witnesses[0]).not.toBe('0x');
    // Key buffer must be zeroed after signing.
    expect(lastKeyRef?.every((byte) => byte === 0)).toBe(true);

    // Key buffer must ALSO be zeroed when signing throws (e.g. mismatched key).
    let failingKeyRef: Uint8Array | undefined;
    const mismatchWallet = createCccSecp256k1FundingWallet({
      client,
      lockScript: userLock,
      fundingLockScriptCellDeps: [fundingDep],
      policy,
      fundingAmount,
      chain,
      getPrivateKey: () => {
        failingKeyRef = new Uint8Array(OTHER_PRIVKEY);
        return failingKeyRef;
      },
    });
    await mismatchWallet.verifyFunding(tx, terms, NETWORK);
    await expect(mismatchWallet.signFundingTransaction(tx)).rejects.toMatchObject({ code: 'AUTH' });
    expect(failingKeyRef?.every((byte) => byte === 0)).toBe(true);
  });

  it('createCccStorageFundingAccount persists funding key in storage, restores address, and guards lock()', async () => {
    const { client, chain, policy, fundingAmount, known, liveCells, lspLock } = await makeFixture();
    const storage = new MemoryStorage();
    const genesisType: Script = {
      code_hash: `0x${'00'.repeat(32)}`,
      hash_type: 'type',
      args: `0x${'33'.repeat(32)}`,
    };
    const matchingHash = JsonRpcTransformers.scriptTo(genesisType).hash();
    vi.spyOn(client, 'getKnownScript').mockResolvedValue({
      ...known,
      codeHash: matchingHash,
    });

    const first = await createCccStorageFundingAccount({
      storage,
      chain,
      ckbRpcUrl: 'http://ckb.example',
      policy,
      client,
      fetch: makeGenesisFetch(genesisType),
    });
    expect(first.address).toMatch(/^ckt1/);

    // Reopening against the same storage restores the identical address and lockScript.
    const second = await createCccStorageFundingAccount({
      storage,
      chain,
      ckbRpcUrl: 'http://ckb.example',
      policy,
      client,
      fetch: makeGenesisFetch(genesisType),
    });
    expect(second.address).toBe(first.address);
    expect(second.lockScript).toEqual(first.lockScript);

    // Build a valid funding tx for the generated account and verify + sign end to end.
    const fee = 100_000n;
    const userInputCap = 1500n * SHANNONS_PER_CKB;
    const lspInputCap = 1200n * SHANNONS_PER_CKB;
    liveCells.set(`${USER_IN.tx_hash}:${BigInt(USER_IN.index)}`, {
      output: { capacity: hex(userInputCap), lock: first.lockScript, type: null },
      data: '0x',
    });
    const tx: Transaction = {
      version: '0x0',
      cell_deps: [first.fundingDep],
      header_deps: [],
      inputs: [
        { since: '0x0', previous_output: USER_IN },
        { since: '0x0', previous_output: LSP_IN },
      ],
      outputs: [
        {
          capacity: hex(fundingAmount + policy.remoteFundingAmount),
          lock: { ...FUNDING_CONTRACT_LOCK, args: `0x${'ab'.repeat(20)}` },
          type: null,
        },
        { capacity: hex(userInputCap - fundingAmount - fee), lock: first.lockScript, type: null },
        { capacity: hex(lspInputCap - policy.remoteFundingAmount), lock: lspLock, type: null },
      ],
      outputs_data: ['0x', '0x', '0x'],
      witnesses: ['0x', '0x'],
    };

    const wallet = first.createWallet(fundingAmount);
    const terms = await wallet.getFundingTerms(NETWORK);
    await wallet.verifyFunding(tx, terms, NETWORK);
    const signed = await wallet.signFundingTransaction(tx);
    expect(signed.witnesses[0]).not.toBe('0x');

    // Locking storage between verify and sign must reject.
    await wallet.verifyFunding(tx, terms, NETWORK);
    storage.lock();
    await expect(wallet.signFundingTransaction(tx)).rejects.toMatchObject({ code: 'VERIFICATION' });

    // Invalid keyId must fail upfront with INVALID_ARGUMENT.
    await expect(
      createCccStorageFundingAccount({
        storage: new MemoryStorage(),
        chain,
        ckbRpcUrl: 'http://ckb.example',
        policy,
        keyId: 'not-a-64-hex-key-id',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('createCccStorageFundingAccount forwards custom headers and fetch to the default CCC client during signing', async () => {
    const { chain, policy, fundingAmount, liveCells, lspLock } = await makeFixture();
    const storage = new MemoryStorage();
    const seenMethods: { method: string; apiKey: string | null }[] = [];
    // Compute a genesis type script whose hash equals public testnet Secp256k1Blake160 codeHash
    // is not needed when we intercept get_block_by_number AND get_transaction/get_live_cell:
    // Use real public testnet Secp256k1Blake160 genesis type script!
    const testnetSecpGenesisType: Script = {
      code_hash: '0x00000000000000000000000000000000000000000000000000545950455f4944',
      hash_type: 'type',
      args: '0x80a65079438314829252d63718d3540736806c8e8a8d8d0a4d09b3e846a871b2',
    };
    const defaultClient = makeOfflineTestnetClient();
    const realKnown = await defaultClient.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
    // Verify test fixture type hash or use spy only if testnet constant differs.
    const typeHashMatches =
      JsonRpcTransformers.scriptTo(testnetSecpGenesisType).hash().toLowerCase() ===
      realKnown.codeHash.toLowerCase();

    const customFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const hdrs = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
      seenMethods.push({ method: body.method, apiKey: hdrs.get('x-api-key') });
      if (body.method === 'get_block_by_number') {
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            transactions: [
              { outputs: [{ type: null }, { type: testnetSecpGenesisType }] },
              { hash: DEP_TX_HASH },
            ],
          },
        });
      }
      if (body.method === 'get_transaction') {
        const txHash = body.params[0] as Hex;
        const cell = liveCells.get(`${txHash}:0`);
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: cell
            ? {
                transaction: {
                  version: '0x0',
                  cell_deps: [],
                  header_deps: [],
                  inputs: [],
                  outputs: [cell.output],
                  outputs_data: [cell.data],
                  witnesses: [],
                },
                tx_status: { status: 'committed' },
              }
            : null,
        });
      }
      throw new Error(`unexpected RPC ${body.method}`);
    }) as unknown as typeof fetch;

    if (!typeHashMatches) {
      // Fallback: match the actual testnet Secp256k1Blake160 codeHash via spy on ClientPublicTestnet prototype.
      vi.spyOn(ccc.ClientPublicTestnet.prototype, 'getKnownScript').mockResolvedValueOnce({
        ...realKnown,
        codeHash: JsonRpcTransformers.scriptTo(testnetSecpGenesisType).hash(),
      });
    }

    const account = await createCccStorageFundingAccount({
      storage,
      chain,
      ckbRpcUrl: 'http://ckb.example',
      policy,
      headers: async () => ({ 'x-api-key': 'secret-ckb-key' }),
      fetch: customFetch,
    });

    const fee = 100_000n;
    const userInputCap = 1500n * SHANNONS_PER_CKB;
    const lspInputCap = 1200n * SHANNONS_PER_CKB;
    liveCells.set(`${USER_IN.tx_hash}:0`, {
      output: { capacity: hex(userInputCap), lock: account.lockScript, type: null },
      data: '0x',
    });
    const tx: Transaction = {
      version: '0x0',
      cell_deps: [account.fundingDep],
      header_deps: [],
      inputs: [
        { since: '0x0', previous_output: USER_IN },
        { since: '0x0', previous_output: LSP_IN },
      ],
      outputs: [
        {
          capacity: hex(fundingAmount + policy.remoteFundingAmount),
          lock: { ...FUNDING_CONTRACT_LOCK, args: `0x${'ab'.repeat(20)}` },
          type: null,
        },
        { capacity: hex(userInputCap - fundingAmount - fee), lock: account.lockScript, type: null },
        { capacity: hex(lspInputCap - policy.remoteFundingAmount), lock: lspLock, type: null },
      ],
      outputs_data: ['0x', '0x', '0x'],
      witnesses: ['0x', '0x'],
    };

    const wallet = account.createWallet(fundingAmount);
    const terms = await wallet.getFundingTerms(NETWORK);
    await wallet.verifyFunding(tx, terms, NETWORK);
    if (!typeHashMatches) {
      vi.spyOn(ccc.ClientPublicTestnet.prototype, 'getKnownScript').mockResolvedValueOnce({
        ...realKnown,
        codeHash: JsonRpcTransformers.scriptTo(testnetSecpGenesisType).hash(),
      });
    }
    const signed = await wallet.signFundingTransaction(tx);
    expect(signed.witnesses[0]).not.toBe('0x');
    expect(seenMethods.some((m) => m.method === 'get_block_by_number' && m.apiKey === 'secret-ckb-key')).toBe(true);
    expect(seenMethods.some((m) => m.method === 'get_transaction' && m.apiKey === 'secret-ckb-key')).toBe(true);
  });

  it('createCccPlainCkbFundingWallet auto-resolves counterpartyCellDeps for non-secp256k1 signers (JoyID/OmniLock)', async () => {
    const { client, chain, lspLock, policy, fundingAmount, liveCells } = await makeFixture();
    const joyIdInfo = await client.getKnownScript(ccc.KnownScript.JoyId);
    const secpInfo = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
    const joyIdLockScript: Script = {
      code_hash: joyIdInfo.codeHash as Hex,
      hash_type: joyIdInfo.hashType as Script['hash_type'],
      args: `0x${'44'.repeat(22)}`,
    };
    const joyIdDep = JsonRpcTransformers.cellDepFrom(joyIdInfo.cellDeps[0].cellDep) as CellDep;
    const secpDep = JsonRpcTransformers.cellDepFrom(secpInfo.cellDeps[0].cellDep) as CellDep;

    const fee = 100_000n;
    const userInputCap = 1500n * SHANNONS_PER_CKB;
    const lspInputCap = 1200n * SHANNONS_PER_CKB;
    liveCells.set(`${USER_IN.tx_hash}:${BigInt(USER_IN.index)}`, {
      output: { capacity: hex(userInputCap), lock: joyIdLockScript, type: null },
      data: '0x',
    });

    const dualDepTx: Transaction = {
      version: '0x0',
      cell_deps: [joyIdDep, secpDep],
      header_deps: [],
      inputs: [
        { since: '0x0', previous_output: USER_IN },
        { since: '0x0', previous_output: LSP_IN },
      ],
      outputs: [
        {
          capacity: hex(fundingAmount + policy.remoteFundingAmount),
          lock: { ...FUNDING_CONTRACT_LOCK, args: `0x${'ab'.repeat(20)}` },
          type: null,
        },
        { capacity: hex(userInputCap - fundingAmount - fee), lock: joyIdLockScript, type: null },
        { capacity: hex(lspInputCap - policy.remoteFundingAmount), lock: lspLock, type: null },
      ],
      outputs_data: ['0x', '0x', '0x'],
      witnesses: ['0x', '0x'],
    };

    const fakeJoyIdSigner = {
      client,
      getRecommendedAddressObj: async () => ({
        script: JsonRpcTransformers.scriptTo(joyIdLockScript),
      }),
      signTransaction: async (cccTx: ccc.Transaction) => {
        const cloned = ccc.Transaction.from(cccTx);
        cloned.witnesses[0] = '0xdeadbeef';
        return cloned;
      },
    } as unknown as ccc.Signer;

    const wallet = await createCccPlainCkbFundingWallet({
      signer: fakeJoyIdSigner,
      policy,
      fundingAmount,
      chain,
    });
    const terms = await wallet.getFundingTerms(NETWORK);
    await expect(wallet.verifyFunding(dualDepTx, terms, NETWORK)).resolves.toEqual([
      USER_IN,
      LSP_IN,
    ]);
    const signed = await wallet.signFundingTransaction(dualDepTx);
    expect(signed.witnesses[0]).toBe('0xdeadbeef');

    // A misbehaving signer that mutates cell_deps during signTransaction must be rejected!
    const mutatingSigner = {
      ...fakeJoyIdSigner,
      signTransaction: async (cccTx: ccc.Transaction) => {
        const cloned = ccc.Transaction.from(cccTx);
        cloned.cellDeps.push(
          ccc.CellDep.from({
            outPoint: { txHash: `0x${'ee'.repeat(32)}`, index: 0 },
            depType: 'code',
          }),
        );
        cloned.witnesses[0] = '0xdeadbeef';
        return cloned;
      },
    } as unknown as ccc.Signer;
    const strictWallet = await createCccPlainCkbFundingWallet({
      signer: mutatingSigner,
      policy,
      fundingAmount,
      chain,
    });
    await strictWallet.verifyFunding(dualDepTx, terms, NETWORK);
    await expect(strictWallet.signFundingTransaction(dualDepTx)).rejects.toMatchObject({
      code: 'VERIFICATION',
      message: expect.stringContaining('altered raw funding transaction'),
    });
  });
});
