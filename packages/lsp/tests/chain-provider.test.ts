import type { Transaction } from 'fiber-lsp-sdk';
import { describe, expect, it } from 'vitest';
import { createCkbRpcChainProvider } from '../src/chain-provider.js';

const TX_HASH = `0x${'11'.repeat(32)}` as const;
const NETWORK = { currency: 'Fibt' } as never;

const committedTx: Transaction = {
  version: '0x2',
  cell_deps: [],
  header_deps: [],
  inputs: [{ since: '0x0', previous_output: { tx_hash: TX_HASH, index: '0x0' } }],
  outputs: [{ capacity: '0x2540be400', lock: { code_hash: TX_HASH, hash_type: 'type', args: '0x' } }],
  outputs_data: ['0x1234'],
  witnesses: [],
};

/**
 * Fake CKB RPC that mirrors the REAL node response shapes:
 * - `get_transaction` attaches a view-level `hash` field to the tx view;
 * - `get_live_cell` only includes `data.content` when called with with_data=true.
 */
function rpcFetch(handler: (method: string, params: unknown[]) => unknown): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    const result = handler(body.method, body.params);
    return new Response(JSON.stringify({ id: 1, jsonrpc: '2.0', result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

function realisticRpc(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'get_transaction':
      return {
        transaction: { hash: TX_HASH, ...committedTx }, // view-level hash, like the real node
        tx_status: { status: 'committed' },
      };
    case 'get_live_cell': {
      const withData = params[1] === true;
      return {
        cell: {
          output: committedTx.outputs[0],
          data: withData
            ? { content: '0x1234', hash: TX_HASH }
            : { hash: TX_HASH }, // real node omits content unless with_data=true
        },
      };
    }
    case 'get_blockchain_info':
      return { median_time: '0x18bcfe573c0' };
    default:
      throw new Error(`unexpected method ${method}`);
  }
}

describe('createCkbRpcChainProvider', () => {
  it('returns only committed transactions, stripped of view-level fields', async () => {
    const provider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      fetch: rpcFetch(realisticRpc),
    });
    const tx = await provider.getTransaction(TX_HASH, NETWORK);
    expect(tx).toEqual(committedTx);
    expect(tx).not.toHaveProperty('hash');
  });

  it('returns null for pending transactions', async () => {
    const provider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      fetch: rpcFetch(() => ({ transaction: committedTx, tx_status: { status: 'pending' } })),
    });
    await expect(provider.getTransaction(TX_HASH, NETWORK)).resolves.toBeNull();
  });

  it('requests live cells with data and maps data.content', async () => {
    const provider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      fetch: rpcFetch((method, params) => {
        expect(method).toBe('get_live_cell');
        expect(params[0]).toEqual({ tx_hash: TX_HASH, index: '0x0' });
        expect(params[1]).toBe(true); // must ask for data content
        return realisticRpc(method, params);
      }),
    });
    const cell = await provider.getLiveCell({ tx_hash: TX_HASH, index: '0x0' }, NETWORK);
    expect(cell).toEqual({ output: committedTx.outputs[0], data: '0x1234' });
  });

  it('returns null for dead cells', async () => {
    const provider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      fetch: rpcFetch(() => ({ cell: null })),
    });
    await expect(
      provider.getLiveCell({ tx_hash: TX_HASH, index: '0x0' }, NETWORK),
    ).resolves.toBeNull();
  });

  it('resolves spent input cells through the creating transaction, hash stripped', async () => {
    const provider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      fetch: rpcFetch(realisticRpc),
    });
    const cell = await provider.getCell({ tx_hash: TX_HASH, index: '0x0' }, NETWORK);
    expect(cell).toEqual({ output: committedTx.outputs[0], data: '0x1234' });
    expect(cell?.output).not.toHaveProperty('hash');
    await expect(provider.getCell({ tx_hash: TX_HASH, index: '0x7' }, NETWORK)).resolves.toBeNull();
  });

  it('returns the chain median time as hex', async () => {
    const provider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      fetch: rpcFetch(realisticRpc),
    });
    await expect(provider.getMedianTime?.(NETWORK)).resolves.toBe('0x18bcfe573c0');
  });

  it('forwards custom headers and surfaces FiberLspError codes for HTTP and RPC errors', async () => {
    let capturedAuth: string | null = null;
    const provider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      headers: async () => ({ authorization: 'Bearer api-key' }),
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedAuth = (init?.headers as Record<string, string>)?.authorization ?? null;
        return new Response(
          JSON.stringify({ id: 1, jsonrpc: '2.0', error: { code: -32600, message: 'bad req' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    await expect(provider.getMedianTime?.(NETWORK)).rejects.toMatchObject({ code: 'RPC' });
    expect(capturedAuth).toBe('Bearer api-key');

    const httpErrorProvider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      fetch: (async () => new Response('down', { status: 503 })) as typeof fetch,
    });
    await expect(httpErrorProvider.getMedianTime?.(NETWORK)).rejects.toMatchObject({
      code: 'NETWORK',
    });

    const nonObjectProvider = createCkbRpcChainProvider({
      rpcUrl: 'http://localhost:8114',
      fetch: (async () => new Response('null', { status: 200 })) as typeof fetch,
    });
    await expect(nonObjectProvider.getMedianTime?.(NETWORK)).rejects.toMatchObject({
      code: 'RPC',
    });
  });
});
