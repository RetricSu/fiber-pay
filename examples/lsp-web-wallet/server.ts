import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import {
  createOperatorTenantRegistration,
  type FiberLspConfigJson,
  type Hex,
  toFiberLspConfigJson,
} from '@fiber-pay/lsp';
import { createTenantRegistrationHandler } from '@fiber-pay/lsp/server';
import { startMockLspNode } from '@fiber-pay/lsp/testing';
import type { WalletConfig } from './src/config.js';

const ckbMethods = new Set([
  'get_block_by_number',
  'get_blockchain_info',
  'get_live_cell',
  'get_transaction',
]);
const lspMethods = new Set([
  'get_channel_signing_status',
  'get_invoice',
  'get_payment',
  'list_channels',
  'list_payments',
  'new_invoice',
  'open_channel_with_external_funding',
  'send_payment',
  'settle_invoice',
  'shutdown_channel',
  'submit_channel_signature',
  'submit_signed_funding_tx',
]);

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

function forward(url: string, body: string, authorization?: string) {
  return fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: {
      'content-type': 'application/json',
      ...(authorization ? { authorization } : {}),
    },
    body,
  });
}

async function readRpcBody(request: Request) {
  const maxBytes = 256 * 1024;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const buffer = new Uint8Array(maxBytes);
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (bytes + value.byteLength > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      buffer.set(value, bytes);
      bytes += value.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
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
  if (!mock && !config.wsUrl)
    throw new Error('The live wallet needs the LSP signing WebSocket URL');

  const ckbRpc = mock ? undefined : required('CKB_RPC_URL');
  let funding: WalletConfig['funding'] = null;
  if (!mock) {
    const response = await forward(
      config.rpcUrl,
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'node_info', params: [] }),
      `Bearer ${operatorToken}`,
    );
    const body = await response.json();
    const info = response.ok ? body.result : null;
    if (!info?.default_funding_lock_script) {
      throw new Error('LSP node_info is unavailable. The operator token needs read("node").');
    }
    funding = {
      counterpartyLock: info.default_funding_lock_script,
      contribution: info.auto_accept_channel_ckb_funding_amount as Hex,
      minimum: info.open_channel_auto_accept_min_ckb_funding_amount as Hex,
    };
  }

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
    authorize: (request) => sameCode(code, request.headers.get('x-lsp-enrollment')),
  });

  async function handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/api/wallet/config') {
      return request.method === 'GET'
        ? Response.json(publicConfig, { headers })
        : error(405, 'Method must be GET');
    }
    if (path === '/api/lsp/register') return register(request);

    if (request.method !== 'POST') return error(405, 'Method must be POST');
    if (request.headers.get('origin') !== origin) return error(403, 'Origin is not allowed');
    if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
      return error(415, 'Expected application/json');
    }
    const body = await readRpcBody(request);
    if (body?.jsonrpc !== '2.0' || !Number.isSafeInteger(body.id) || !Array.isArray(body.params)) {
      return error(400, 'Expected one JSON-RPC request');
    }
    const isLsp = path === '/api/lsp/rpc';
    const upstream = isLsp ? config.rpcUrl : ckbRpc;
    if (!upstream || !(isLsp ? lspMethods : ckbMethods).has(body.method)) {
      return error(403, 'RPC method is unavailable');
    }
    const authorization = request.headers.get('authorization');
    if (
      isLsp &&
      (!authorization?.startsWith('Bearer ') || authorization === `Bearer ${operatorToken}`)
    ) {
      return error(401, 'Tenant credential required');
    }
    try {
      const response = await forward(
        upstream,
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          method: body.method,
          params: body.params,
        }),
        isLsp ? (authorization ?? undefined) : undefined,
      );
      return new Response(response.body, {
        status: response.status,
        headers: { ...headers, 'content-type': 'application/json' },
      });
    } catch {
      return error(502, 'RPC upstream is unavailable');
    }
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
