import type { Cell, ChainProvider, Hex, NetworkConfig, OutPoint, Transaction } from 'fiber-lsp-sdk';

export interface CkbRpcChainProviderOptions {
  /**
   * CKB JSON-RPC endpoint the app trusts for on-chain verification
   * (e.g. `https://testnet.ckb.dev` or a self-hosted node).
   */
  rpcUrl: string;
  /** Custom fetch implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

interface JsonRpcError {
  code: number;
  message: string;
}

/** CKB node `get_transaction` result shape (subset we rely on). */
interface CkbTransactionWithStatus {
  /** The tx view includes an extra view-level `hash` field the SDK type does not carry. */
  transaction: Transaction & { hash?: Hex };
  tx_status: { status: string };
}

/** CKB node `get_live_cell` result shape. */
interface CkbLiveCell {
  cell: {
    output: Cell['output'];
    data: { content: Hex; hash: Hex };
  } | null;
}

/** CKB node `get_blockchain_info` result shape (subset). */
interface CkbBlockchainInfo {
  median_time: Hex;
}

/**
 * Create a `ChainProvider` backed by a plain CKB JSON-RPC endpoint.
 *
 * The Hosted LSP SDK uses this provider to independently verify channel
 * funding and refunds on chain, so the endpoint must be a source your app
 * trusts for the configured network — never the LSP operator's own node.
 *
 * `getMedianTime` is implemented via `get_blockchain_info`, which the SDK
 * requires for receiving payments (invoice preimage release).
 */
export function createCkbRpcChainProvider(options: CkbRpcChainProviderOptions): ChainProvider {
  const { rpcUrl } = options;
  const fetchImpl = options.fetch ?? fetch;
  let nextId = 1;

  async function call<T>(method: string, params: unknown[]): Promise<T | null> {
    const response = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: nextId++, jsonrpc: '2.0', method, params }),
    });
    if (!response.ok) {
      throw new Error(`CKB RPC ${method} failed: HTTP ${response.status}`);
    }
    const body = (await response.json()) as { result?: T; error?: JsonRpcError | null };
    if (body.error) {
      throw new Error(`CKB RPC ${method} failed: ${body.error.code} ${body.error.message}`);
    }
    return body.result ?? null;
  }

  async function getCommittedTransaction(hash: Hex): Promise<Transaction | null> {
    const result = await call<CkbTransactionWithStatus>('get_transaction', [hash]);
    if (!result || result.tx_status?.status !== 'committed') {
      return null;
    }
    // Strip view-level extras (e.g. `hash`): downstream verification compares
    // and hashes the raw transaction structurally, so the object must carry
    // exactly the Transaction fields.
    const tx = result.transaction;
    return {
      version: tx.version,
      cell_deps: tx.cell_deps,
      header_deps: tx.header_deps,
      inputs: tx.inputs,
      outputs: tx.outputs,
      outputs_data: tx.outputs_data,
      witnesses: tx.witnesses,
    };
  }

  return {
    async getTransaction(hash: Hex, _network: NetworkConfig): Promise<Transaction | null> {
      return getCommittedTransaction(hash);
    },

    async getLiveCell(outPoint: OutPoint, _network: NetworkConfig): Promise<Cell | null> {
      // with_data must be true: the SDK verifies against the cell's actual
      // data content, not just its hash.
      const result = await call<CkbLiveCell>('get_live_cell', [outPoint, true]);
      if (!result?.cell) {
        return null;
      }
      return { output: result.cell.output, data: result.cell.data.content };
    },

    async getCell(outPoint: OutPoint, _network: NetworkConfig): Promise<Cell | null> {
      // Inputs may already be spent, so resolve via the creating transaction
      // instead of the live-cell index.
      const tx = await getCommittedTransaction(outPoint.tx_hash);
      if (!tx) {
        return null;
      }
      const index = Number.parseInt(outPoint.index, 16);
      const output = tx.outputs[index];
      const data = tx.outputs_data[index];
      if (!output || data === undefined) {
        return null;
      }
      return { output, data };
    },

    async getMedianTime(_network: NetworkConfig): Promise<Hex> {
      const info = await call<CkbBlockchainInfo>('get_blockchain_info', []);
      if (!info?.median_time) {
        throw new Error('CKB RPC get_blockchain_info returned no median_time');
      }
      return info.median_time;
    },
  };
}
