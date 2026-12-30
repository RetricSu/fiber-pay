import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import {
  createOperatorTenantRegistration,
  type FiberLspConfigJson,
  fetchLspFundingPolicy,
  toFiberLspConfigJson,
  toLspFundingPolicyJson,
} from '@fiber-pay/lsp';
import {
  createCkbRpcProxyHandler,
  createLspRpcProxyHandler,
  createTenantRegistrationHandler,
} from '@fiber-pay/lsp/server';
import { startMockLspNode } from '@fiber-pay/lsp/testing';
import type { WalletConfig } from './src/config.js';

const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const error = (status: number, message: string) =>
  Response.json({ error: message }, { status, headers });

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Set ${name} before starting the live wallet`);
  return value;
}

function sameCode(expected: string, received: string | null) {
  const left = Buffer.from(expected);
  const right = Buffer.from(received ?? '');
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function createWalletBackend(mock: boolean) {
  const origin = new URL(process.env.LSP_APP_ORIGIN ?? 'http://127.0.0.1:5178').origin;
  const code = mock
    ? (process.env.LSP_ENROLLMENT_CODE ?? 'local-mock-enroll')
    : required('LSP_ENROLLMENT_CODE');
  const mockNode = mock ? await startMockLspNode() : undefined;
  const config: FiberLspConfigJson = mockNode
    ? toFiberLspConfigJson(mockNode.fiberLspConfig())
    : JSON.parse(await readFile(required('LSP_CONFIG_JSON'), 'utf8'));
  const operatorToken = mockNode?.operatorToken ?? required('LSP_OPERATOR_TOKEN');
  if (code === operatorToken) throw new Error('Enrollment code must differ from operator token');
  if (config.network.currency !== 'Fibd' && config.network.currency !== 'Fibt') {
    throw new Error('The wallet supports devnet and testnet');
  }
  if (!mock && !config.wsUrl) {
    throw new Error('The live wallet needs the LSP signing WebSocket URL');
  }

  const ckbRpc = mock ? undefined : required('CKB_RPC_URL');
  const funding = mock
    ? null
    : toLspFundingPolicyJson(
        await fetchLspFundingPolicy({ rpcUrl: config.rpcUrl, token: operatorToken }),
      );

  const confirmationTimeoutMs = Number(process.env.LSP_CONFIRMATION_TIMEOUT_MS ?? 60_000);
  if (
    !Number.isSafeInteger(confirmationTimeoutMs) ||
    confirmationTimeoutMs < 100 ||
    confirmationTimeoutMs > 300_000
  ) {
    throw new Error('LSP_CONFIRMATION_TIMEOUT_MS must be an integer in 100..300000');
  }

  // Make the published RPC binding stable across restarts of the local mock.
  const publicConfig: WalletConfig = {
    lsp: {
      rpcUrl: new URL('/api/lsp/rpc', origin).href,
      wsUrl: config.wsUrl,
      nodePublicKey: config.nodePublicKey,
      network: config.network,
    },
    confirmationTimeoutMs,
    funding,
  };

  const register = createTenantRegistrationHandler({
    origin,
    registration: createOperatorTenantRegistration({ rpcUrl: config.rpcUrl, token: operatorToken }),
    authorize: (request) =>
      sameCode(code, request.headers.get('x-lsp-enrollment'))
        ? { allowed: true }
        : { allowed: false, status: 403, error: 'Invalid enrollment code' },
    onError: (failure) => console.error('[lsp/register] upstream failed:', failure),
  });

  const proxyLsp = createLspRpcProxyHandler({
    rpcUrl: config.rpcUrl,
    origin,
    forbiddenTokens: operatorToken,
    onError: (failure, { method }) => console.error(`[lsp/rpc:${method}] failed:`, failure),
  });

  const proxyCkb = ckbRpc
    ? createCkbRpcProxyHandler({
        rpcUrl: ckbRpc,
        origin,
        onError: (failure, { method }) => console.error(`[ckb/rpc:${method}] failed:`, failure),
      })
    : undefined;

  async function handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/api/wallet/config') {
      return request.method === 'GET'
        ? Response.json(publicConfig, { headers })
        : error(405, 'Method must be GET');
    }
    if (path === '/api/lsp/register') return register(request);
    if (path === '/api/lsp/rpc') return proxyLsp(request);
    if (path === '/api/ckb') {
      return proxyCkb ? proxyCkb(request) : error(403, 'CKB RPC proxy is unavailable in mock mode');
    }
    return error(404, 'Not found');
  }

  const routes = new Set(['/api/wallet/config', '/api/lsp/register', '/api/lsp/rpc', '/api/ckb']);
  return {
    close: () => mockNode?.close(),
    middleware(req: IncomingMessage, res: ServerResponse, next: () => void) {
      const url = new URL(req.url ?? '/', origin);
      if (!routes.has(url.pathname)) return next();
      const requestHeaders = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') requestHeaders.set(key, value);
      }
      const request = new Request(new URL(url.pathname, origin), {
        method: req.method,
        headers: requestHeaders,
        ...(req.method === 'GET' || req.method === 'HEAD'
          ? {}
          : {
              body: Readable.toWeb(req) as ReadableStream<Uint8Array>,
              duplex: 'half',
            }),
      });
      void handle(request)
        .then(async (response) => {
          const body = await response.text();
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(body);
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502, headers);
          res.end();
        });
    },
  };
}
