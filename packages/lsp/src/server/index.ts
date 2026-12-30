import type { RegisterLspTenantParams, TenantRegistration } from 'fiber-lsp-sdk';

export type AuthorizeResult =
  | boolean
  | {
      allowed: boolean;
      /** HTTP status code when rejected (400..599). Default 403. */
      status?: number;
      /** Safe client-facing rejection message. Default "Registration is not authorized". */
      error?: string;
    };

export interface TenantRegistrationHandlerOptions {
  /** Server-only transport initialized with the operator credential. */
  registration: TenantRegistration;
  /** Exact browser origin(s) allowed to submit proofs. */
  origin: string | readonly string[];
  /** Enforce your app's authentication, proof ownership and registration policy. */
  authorize: (
    request: Request,
    proof: RegisterLspTenantParams,
  ) => AuthorizeResult | Promise<AuthorizeResult>;
  /**
   * Optional server-side error hook invoked before returning a redacted 502
   * response to the browser (for logging/observability).
   */
  onError?: (error: unknown, context: { request: Request; proof: RegisterLspTenantParams }) => void;
}

/** Default JSON-RPC methods a browser tenant client is allowed to invoke through the LSP proxy. */
export const DEFAULT_LSP_PROXY_METHODS = [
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
] as const;

/** Default read-only CKB JSON-RPC methods a browser wallet needs for independent verification. */
export const DEFAULT_CKB_PROXY_METHODS = [
  'get_block_by_number',
  'get_blockchain_info',
  'get_live_cell',
  'get_transaction',
] as const;

export interface LspRpcProxyHandlerOptions {
  /** Upstream LSP node JSON-RPC URL. */
  rpcUrl: string;
  /** Exact browser origin(s) allowed to invoke the proxy. */
  origin: string | readonly string[];
  /**
   * Server-only operator token(s) that must NEVER be accepted from browser
   * clients in the `Authorization` header. Passing your operator token here
   * ensures a leaked/misconfigured client cannot escalate through the tenant proxy.
   */
  forbiddenTokens?:
    | string
    | readonly string[]
    | (() => string | readonly string[] | Promise<string | readonly string[]>);
  /** Allowed tenant RPC methods. Defaults to `DEFAULT_LSP_PROXY_METHODS`. */
  allowedMethods?: readonly string[];
  /** Maximum JSON-RPC request body size in bytes. Default 262_144 (256 KiB). */
  maxBodyBytes?: number;
  /** Upstream request timeout in milliseconds. Default 15_000. */
  timeoutMs?: number;
  /** Optional server-side error hook invoked before returning a redacted 502. */
  onError?: (error: unknown, context: { request: Request; method: string }) => void;
  fetch?: typeof fetch;
}

export interface CkbRpcProxyHandlerOptions {
  /** Independently trusted upstream CKB JSON-RPC URL. */
  rpcUrl: string;
  /** Exact browser origin(s) allowed to invoke the proxy. */
  origin: string | readonly string[];
  /** Allowed read-only CKB RPC methods. Defaults to `DEFAULT_CKB_PROXY_METHODS`. */
  allowedMethods?: readonly string[];
  /** Optional server-side headers for the upstream CKB RPC (e.g. API key). */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Maximum JSON-RPC request body size in bytes. Default 65_536 (64 KiB). */
  maxBodyBytes?: number;
  /** Upstream request timeout in milliseconds. Default 15_000. */
  timeoutMs?: number;
  /** Optional server-side error hook invoked before returning a redacted 502. */
  onError?: (error: unknown, context: { request: Request; method: string }) => void;
  fetch?: typeof fetch;
}

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};
const MAX_PROOF_BYTES = 1024;
const DEFAULT_LSP_MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_CKB_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_PROXY_TIMEOUT_MS = 15_000;
const textEncoder = new TextEncoder();

function jsonError(status: number, message: string, extraHeaders?: Record<string, string>) {
  return Response.json(
    { error: message },
    { status, headers: { ...SECURITY_HEADERS, ...extraHeaders } },
  );
}

function normalizeOrigins(origin: string | readonly string[]): Set<string> {
  const list = typeof origin === 'string' ? [origin] : [...origin];
  if (list.length === 0) {
    throw new Error('At least one browser origin is required');
  }
  const normalized = new Set<string>();
  for (const item of list) {
    const parsed = new URL(item).origin;
    if (parsed === 'null') throw new Error('A browser origin is required');
    normalized.add(parsed);
  }
  return normalized;
}

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = textEncoder.encode(left);
  const b = textEncoder.encode(right);
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
      length += value.byteLength;
    }
    const combined = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(combined));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function readProof(request: Request): Promise<RegisterLspTenantParams | null> {
  const input = await readBoundedJson(request, MAX_PROOF_BYTES);
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).length !== 4
  ) {
    return null;
  }
  const { root_signer_pubkey, request_id, signed_at, signature } = input as Record<string, unknown>;
  if (
    typeof root_signer_pubkey !== 'string' ||
    !/^(02|03)[0-9a-f]{64}$/.test(root_signer_pubkey) ||
    typeof request_id !== 'string' ||
    !/^0x[0-9a-f]{64}$/.test(request_id) ||
    typeof signed_at !== 'string' ||
    !/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/.test(signed_at) ||
    typeof signature !== 'string' ||
    !/^[0-9a-f]{128}$/.test(signature)
  ) {
    return null;
  }
  return {
    root_signer_pubkey,
    request_id: request_id as `0x${string}`,
    signed_at: signed_at as `0x${string}`,
    signature,
  };
}

interface ParsedRpcRequest {
  id: number | string;
  method: string;
  params: unknown[];
}

async function readRpcRequest(
  request: Request,
  maxBytes: number,
): Promise<ParsedRpcRequest | null> {
  const input = await readBoundedJson(request, maxBytes);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { jsonrpc, id, method, params } = input as Record<string, unknown>;
  const validId =
    (typeof id === 'number' && Number.isSafeInteger(id)) ||
    (typeof id === 'string' && id.length <= 128);
  if (jsonrpc !== '2.0' || !validId || typeof method !== 'string' || !Array.isArray(params)) {
    return null;
  }
  return { id: id as number | string, method, params };
}

function checkPostOriginJson(request: Request, allowedOrigins: Set<string>): Response | null {
  if (request.method !== 'POST') {
    return jsonError(405, 'Method must be POST', { allow: 'POST' });
  }
  const requestOrigin = request.headers.get('origin');
  if (!requestOrigin || !allowedOrigins.has(requestOrigin)) {
    return jsonError(403, 'Origin is not allowed');
  }
  if (
    request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  ) {
    return jsonError(415, 'Expected application/json');
  }
  return null;
}

/** Fetch-compatible registration endpoint. The LSP verifies proof signatures and freshness. */
export function createTenantRegistrationHandler(options: TenantRegistrationHandlerOptions) {
  const allowedOrigins = normalizeOrigins(options.origin);

  return async function register(request: Request): Promise<Response> {
    const preflightError = checkPostOriginJson(request, allowedOrigins);
    if (preflightError) return preflightError;

    const proof = await readProof(request);
    if (!proof) return jsonError(400, 'Invalid registration proof');

    try {
      const verdict = await options.authorize(request, proof);
      if (typeof verdict === 'boolean') {
        if (!verdict) return jsonError(403, 'Registration is not authorized');
      } else if (!verdict.allowed) {
        const status =
          verdict.status !== undefined &&
          Number.isSafeInteger(verdict.status) &&
          verdict.status >= 400 &&
          verdict.status <= 599
            ? verdict.status
            : 403;
        return jsonError(status, verdict.error ?? 'Registration is not authorized');
      }

      const result = await options.registration.register(proof);
      return Response.json(
        {
          tenant: result.tenant,
          access_token: result.access_token,
          expires_at_ms: result.expires_at_ms,
        },
        { headers: SECURITY_HEADERS },
      );
    } catch (error) {
      try {
        options.onError?.(error, { request, proof });
      } catch {
        // Logging hooks must never leak errors or mask the redacted response.
      }
      return jsonError(502, 'Tenant registration failed');
    }
  };
}

/**
 * Fetch-compatible tenant JSON-RPC proxy for browser wallets.
 *
 * Enforces origin checking, POST + `application/json`, bounded single-request
 * JSON-RPC 2.0 parsing, a strict tenant method allowlist, Bearer tenant token
 * presence, and protection against forwarding server-side operator tokens.
 * Preserves 2xx/401/403 status codes expected by `fiber-lsp-sdk` while
 * redacting 5xx/transport errors.
 */
export function createLspRpcProxyHandler(options: LspRpcProxyHandlerOptions) {
  const allowedOrigins = normalizeOrigins(options.origin);
  const upstreamUrl = new URL(options.rpcUrl);
  if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
    throw new Error('rpcUrl must use http: or https:');
  }
  const allowedMethods = new Set(options.allowedMethods ?? DEFAULT_LSP_PROXY_METHODS);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_LSP_MAX_BODY_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  assertPositiveInt(maxBodyBytes, 'maxBodyBytes');
  assertPositiveInt(timeoutMs, 'timeoutMs');
  const fetchImpl = options.fetch ?? fetch;

  async function resolveForbiddenTokens(): Promise<string[]> {
    if (!options.forbiddenTokens) return [];
    const raw =
      typeof options.forbiddenTokens === 'function'
        ? await options.forbiddenTokens()
        : options.forbiddenTokens;
    const list = typeof raw === 'string' ? [raw] : [...raw];
    return list.map((t) => t.trim()).filter((t) => t.length > 0);
  }

  return async function proxyLspRpc(request: Request): Promise<Response> {
    const preflightError = checkPostOriginJson(request, allowedOrigins);
    if (preflightError) return preflightError;

    const rpc = await readRpcRequest(request, maxBodyBytes);
    if (!rpc) return jsonError(400, 'Expected one JSON-RPC request');

    if (!allowedMethods.has(rpc.method)) {
      return jsonError(403, 'RPC method is unavailable');
    }

    const authorization = request.headers.get('authorization');
    const bearer = /^Bearer (.+)$/.exec(authorization ?? '')?.[1]?.trim();
    if (!bearer || /\s/.test(bearer)) {
      return jsonError(401, 'Tenant credential required');
    }

    try {
      const forbidden = await resolveForbiddenTokens();
      if (forbidden.some((token) => constantTimeEqual(bearer, token))) {
        return jsonError(401, 'Tenant credential required');
      }

      const upstream = await fetchImpl(upstreamUrl.href, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          method: rpc.method,
          params: rpc.params,
        }),
      });
      if (upstream.status >= 500) {
        void upstream.body?.cancel().catch(() => {});
        throw new Error(`Upstream LSP RPC returned HTTP ${upstream.status}`);
      }
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { ...SECURITY_HEADERS, 'content-type': 'application/json' },
      });
    } catch (error) {
      try {
        options.onError?.(error, { request, method: rpc.method });
      } catch {
        // Ignore hook failures.
      }
      return jsonError(502, 'RPC upstream is unavailable');
    }
  };
}

/**
 * Fetch-compatible read-only CKB JSON-RPC proxy for browser wallets.
 *
 * Enforces origin checking, POST + `application/json`, bounded single-request
 * JSON-RPC 2.0 parsing, and a strict read-only method allowlist. Never forwards
 * browser `Authorization` headers to the CKB upstream, and redacts non-2xx
 * upstream responses so server-side CKB credentials or provider error bodies
 * never leak to the browser.
 */
export function createCkbRpcProxyHandler(options: CkbRpcProxyHandlerOptions) {
  const allowedOrigins = normalizeOrigins(options.origin);
  const upstreamUrl = new URL(options.rpcUrl);
  if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
    throw new Error('rpcUrl must use http: or https:');
  }
  const allowedMethods = new Set(options.allowedMethods ?? DEFAULT_CKB_PROXY_METHODS);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_CKB_MAX_BODY_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  assertPositiveInt(maxBodyBytes, 'maxBodyBytes');
  assertPositiveInt(timeoutMs, 'timeoutMs');
  const fetchImpl = options.fetch ?? fetch;

  return async function proxyCkbRpc(request: Request): Promise<Response> {
    const preflightError = checkPostOriginJson(request, allowedOrigins);
    if (preflightError) return preflightError;

    const rpc = await readRpcRequest(request, maxBodyBytes);
    if (!rpc) return jsonError(400, 'Expected one JSON-RPC request');

    if (!allowedMethods.has(rpc.method)) {
      return jsonError(403, 'RPC method is unavailable');
    }

    try {
      const extraHeaders =
        typeof options.headers === 'function' ? await options.headers() : options.headers;
      const upstreamHeaders = new Headers(extraHeaders);
      upstreamHeaders.set('content-type', 'application/json');
      const upstream = await fetchImpl(upstreamUrl.href, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: upstreamHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          method: rpc.method,
          params: rpc.params,
        }),
      });
      if (!upstream.ok) {
        void upstream.body?.cancel().catch(() => {});
        throw new Error(`Upstream CKB RPC returned HTTP ${upstream.status}`);
      }
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { ...SECURITY_HEADERS, 'content-type': 'application/json' },
      });
    } catch (error) {
      try {
        options.onError?.(error, { request, method: rpc.method });
      } catch {
        // Ignore hook failures.
      }
      return jsonError(502, 'RPC upstream is unavailable');
    }
  };
}
