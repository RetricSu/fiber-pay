import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hex, NetworkConfig, Script } from 'fiber-lsp-sdk';
import { tenantIdFromRootSignerPubkey } from './blake2b.js';

/**
 * In-process mock of the LSP operator node RPC boundary, for tests and
 * offline demos. It implements the JSON-RPC surface the tenant SDK and
 * operator helpers touch on the zero-channel journey:
 *
 * - `lsp_register_tenant` (privileged, Bearer operator token)
 * - `node_info`, `lsp_get_status` (Bearer operator token)
 * - `list_channels`, `list_payments` (Bearer tenant access token)
 * - Optional custom method overrides via `handlers`
 *
 * Channel open/payment protocol flows are NOT simulated — those need a real
 * fnn v0.11.0-rc1 devnet node. Registration proofs are NOT cryptographically
 * verified and replay is not prevented: this is a test double for the
 * transport and lifecycle, not a security model.
 */

export interface MockRpcContext {
  token: string;
  tenantId?: string;
  isOperator: boolean;
}

export type MockRpcHandler = (
  params: unknown[],
  context: MockRpcContext,
) => unknown | Promise<unknown>;

export interface MockLspNode {
  url: string;
  operatorToken: string;
  /** fiberLsp config fragment pointing at this node. */
  fiberLspConfig(): {
    rpcUrl: string;
    nodePublicKey: string;
    network: NetworkConfig;
  };
  /** Revoke all issued tenant tokens, or only those belonging to `tenantId`. */
  revokeTokens(tenantId?: string): void;
  close(): Promise<void>;
}

export interface MockLspNodeOptions {
  port?: number;
  /** Milliseconds until issued tenant tokens expire. Default 1 hour. */
  tokenTtlMs?: number;
  /** Custom default funding lock script reported by `node_info`. */
  defaultFundingLockScript?: Script;
  /** Custom auto-accept contribution reported by `node_info` (hex shannons). */
  autoAcceptFundingAmount?: Hex;
  /** Custom auto-accept minimum reported by `node_info` (hex shannons). */
  autoAcceptMinFundingAmount?: Hex;
  /**
   * Optional method overrides for any RPC method other than `lsp_register_tenant`.
   * Invoked after Bearer auth checks.
   */
  handlers?: Record<string, MockRpcHandler>;
}

// Compressed generator point of secp256k1 — always a valid pubkey.
const NODE_PUBLIC_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

const SCRIPT_CODE_HASH = `0x${'5e'.repeat(32)}` as const;
const DEFAULT_FUNDING_LOCK: Script = {
  code_hash: `0x${'9b'.repeat(32)}`,
  hash_type: 'type',
  args: `0x${'aa'.repeat(20)}`,
};
const DEFAULT_AUTO_ACCEPT_AMOUNT: Hex = '0x174876e800'; // 1000 CKB
const DEFAULT_AUTO_ACCEPT_MIN: Hex = '0x174876e800'; // 1000 CKB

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
  const defaultFundingLock = options.defaultFundingLockScript ?? DEFAULT_FUNDING_LOCK;
  const autoAcceptFundingAmount = options.autoAcceptFundingAmount ?? DEFAULT_AUTO_ACCEPT_AMOUNT;
  const autoAcceptMinFundingAmount = options.autoAcceptMinFundingAmount ?? DEFAULT_AUTO_ACCEPT_MIN;
  const customHandlers = options.handlers ?? {};

  // Expiry is tracked per access token. Matching fnn v0.11.0-rc1 semantics,
  // re-registration (credential refresh) issues a new token while the old one
  // stays valid until its own expiry; `revokeTokens()` simulates epoch revocation.
  const tokens = new Map<string, { tenantId: string; expiresAt: number }>();
  const tenants = new Set<string>();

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
      const rpcParams = Array.isArray(rpc.params) ? rpc.params : [];
      const params = (rpcParams[0] ?? {}) as Record<string, unknown>;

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
        const accessToken = `tenant-${randomBytes(16).toString('hex')}`;
        const expiresAt = Date.now() + tokenTtlMs;
        tokens.set(accessToken, { tenantId, expiresAt });
        tenants.add(tenantId);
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

      const isOperator = bearer === operatorToken;
      const grant = bearer ? tokens.get(bearer) : undefined;
      const validTenant = grant && grant.expiresAt > Date.now() ? grant : undefined;

      // Operator-only methods.
      if (method === 'node_info' || method === 'lsp_get_status') {
        if (!isOperator) {
          fail(401, id, -32999, 'Operator credential rejected');
          return;
        }
        const custom = Object.hasOwn(customHandlers, method) ? customHandlers[method] : undefined;
        if (custom) {
          void Promise.resolve()
            .then(() => custom(rpcParams, { token: bearer, isOperator: true }))
            .then((result) => reply({ jsonrpc: '2.0', id, result }))
            .catch((error) =>
              fail(200, id, -32000, error instanceof Error ? error.message : String(error)),
            );
          return;
        }
        if (method === 'node_info') {
          reply({
            jsonrpc: '2.0',
            id,
            result: {
              node_id: NODE_PUBLIC_KEY,
              version: '0.11.0-rc1-mock',
              default_funding_lock_script: defaultFundingLock,
              auto_accept_channel_ckb_funding_amount: autoAcceptFundingAmount,
              open_channel_auto_accept_min_ckb_funding_amount: autoAcceptMinFundingAmount,
            },
          });
          return;
        }
        const now = Date.now();
        const activeCount = new Set(
          [...tokens.values()].filter((g) => g.expiresAt > now).map((g) => g.tenantId),
        ).size;
        reply({
          jsonrpc: '2.0',
          id,
          result: {
            public_node_id: NODE_PUBLIC_KEY,
            registered_tenants: `0x${tenants.size.toString(16)}`,
            active_tenants: `0x${activeCount.toString(16)}`,
          },
        });
        return;
      }

      // Everything below requires a live tenant access token (or operator token for custom overrides).
      const custom =
        typeof method === 'string' && Object.hasOwn(customHandlers, method)
          ? customHandlers[method]
          : undefined;
      if (!validTenant && !(custom && isOperator)) {
        fail(401, id, -32999, 'Tenant credential rejected');
        return;
      }

      if (custom && bearer) {
        void Promise.resolve()
          .then(() =>
            custom(rpcParams, {
              token: bearer,
              tenantId: validTenant?.tenantId,
              isOperator,
            }),
          )
          .then((result) => reply({ jsonrpc: '2.0', id, result }))
          .catch((error) =>
            fail(200, id, -32000, error instanceof Error ? error.message : String(error)),
          );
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
    revokeTokens(tenantId?: string) {
      if (tenantId === undefined) {
        tokens.clear();
        return;
      }
      for (const [token, grant] of tokens) {
        if (grant.tenantId === tenantId) tokens.delete(token);
      }
    },
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
