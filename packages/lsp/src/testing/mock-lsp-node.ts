import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NetworkConfig } from 'fiber-lsp-sdk';
import { tenantIdFromRootSignerPubkey } from './blake2b.js';

/**
 * In-process mock of the LSP operator node RPC boundary, for tests and
 * offline demos. It implements the small JSON-RPC surface the tenant SDK
 * touches on the zero-channel journey:
 *
 * - `lsp_register_tenant` (privileged, Bearer operator token)
 * - `list_channels`, `list_payments` (Bearer tenant access token)
 *
 * Channel open/payment protocol flows are NOT simulated — those need a real
 * fnn v0.11.0-rc1 devnet node. Registration proofs are NOT cryptographically
 * verified and replay is not prevented: this is a test double for the
 * transport and lifecycle, not a security model.
 */

export interface MockLspNode {
  url: string;
  operatorToken: string;
  /** fiberLsp config fragment pointing at this node. */
  fiberLspConfig(): {
    rpcUrl: string;
    nodePublicKey: string;
    network: NetworkConfig;
  };
  close(): Promise<void>;
}

export interface MockLspNodeOptions {
  port?: number;
  /** Milliseconds until issued tenant tokens expire. Default 1 hour. */
  tokenTtlMs?: number;
}

// Compressed generator point of secp256k1 — always a valid pubkey.
const NODE_PUBLIC_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

const SCRIPT_CODE_HASH = `0x${'5e'.repeat(32)}` as const;

function mockNetwork(): NetworkConfig {
  return {
    currency: 'Fibd',
    fundingLock: { code_hash: SCRIPT_CODE_HASH, hash_type: 'type', args: '0x' },
    commitmentLock: { code_hash: SCRIPT_CODE_HASH, hash_type: 'type', args: '0x' },
    commitmentCellDeps: 1,
    epochDurationMs: 4000,
    minimumShutdownFee: 1000n,
    fundingCellDeps: [],
  };
}

interface JsonRpcBody {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown[];
}

export async function startMockLspNode(options: MockLspNodeOptions = {}): Promise<MockLspNode> {
  const operatorToken = `operator-${randomBytes(8).toString('hex')}`;
  const tokenTtlMs = options.tokenTtlMs ?? 3_600_000;
  const tenants = new Map<string, { token: string; expiresAt: number }>();
  // Expiry is tracked per access token: re-registration rotates the token and
  // revokes the previous one instead of silently extending it.
  const tokens = new Map<string, { tenantId: string; expiresAt: number }>();

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
      const reply = (payload: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const fail = (status: number, id: unknown, code: number, message: string) => {
        if (status !== 200) {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
          return;
        }
        reply({ jsonrpc: '2.0', id, error: { code, message } });
      };

      let rpc: JsonRpcBody;
      try {
        rpc = JSON.parse(body) as JsonRpcBody;
      } catch {
        fail(200, null, -32700, 'Parse error');
        return;
      }
      const { id, method } = rpc;
      const params = (rpc.params?.[0] ?? {}) as Record<string, unknown>;

      if (method === 'lsp_register_tenant') {
        if (bearer !== operatorToken) {
          fail(401, id, -32999, 'Operator credential rejected');
          return;
        }
        const pubkey = String(params.root_signer_pubkey ?? '');
        if (!/^(02|03)[0-9a-f]{64}$/.test(pubkey)) {
          fail(200, id, -32602, 'Invalid root_signer_pubkey');
          return;
        }
        const tenantId = tenantIdFromRootSignerPubkey(pubkey);
        const previous = tenants.get(tenantId);
        if (previous) tokens.delete(previous.token); // rotate: revoke the old token
        const accessToken = `tenant-${randomBytes(16).toString('hex')}`;
        const expiresAt = Date.now() + tokenTtlMs;
        tenants.set(tenantId, { token: accessToken, expiresAt });
        tokens.set(accessToken, { tenantId, expiresAt });
        reply({
          jsonrpc: '2.0',
          id,
          result: {
            tenant: {
              tenant_id: tenantId,
              root_signer_pubkey: pubkey,
              invoice_pubkey: NODE_PUBLIC_KEY,
              channels: [],
              created_at: `0x${Date.now().toString(16)}`,
              runtime_status: 'active',
            },
            access_token: accessToken,
            expires_at_ms: `0x${expiresAt.toString(16)}`,
          },
        });
        return;
      }

      // Everything below requires a live tenant access token.
      const grant = bearer ? tokens.get(bearer) : undefined;
      if (!grant || grant.expiresAt <= Date.now()) {
        fail(401, id, -32999, 'Tenant credential rejected');
        return;
      }

      switch (method) {
        case 'list_channels':
          reply({ jsonrpc: '2.0', id, result: { channels: [] } });
          return;
        case 'list_payments':
          reply({ jsonrpc: '2.0', id, result: { payments: [], last_cursor: null } });
          return;
        default:
          fail(200, id, -32601, `Mock LSP node does not implement ${String(method)}`);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    operatorToken,
    fiberLspConfig: () => ({ rpcUrl: url, nodePublicKey: NODE_PUBLIC_KEY, network: mockNetwork() }),
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
