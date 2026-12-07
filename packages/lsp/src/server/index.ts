import type { RegisterLspTenantParams, TenantRegistration } from 'fiber-lsp-sdk';

export interface TenantRegistrationHandlerOptions {
  /** Server-only transport initialized with the operator credential. */
  registration: TenantRegistration;
  /** Exact browser origin allowed to submit proofs. */
  origin: string;
  /** Enforce your app's authentication, proof ownership and registration policy. */
  authorize: (request: Request, proof: RegisterLspTenantParams) => boolean | Promise<boolean>;
}

const MAX_PROOF_BYTES = 1024;

async function readProof(request: Request): Promise<RegisterLspTenantParams | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const body = new Uint8Array(MAX_PROOF_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > body.length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      body.set(value, length);
      length += value.byteLength;
    }
    const input: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(0, length)),
    );
    if (!input || typeof input !== 'object' || Object.keys(input).length !== 4) return null;
    const { root_signer_pubkey, request_id, signed_at, signature } = input as Record<
      string,
      unknown
    >;
    if (
      typeof root_signer_pubkey !== 'string' ||
      !/^(02|03)[0-9a-f]{64}$/.test(root_signer_pubkey) ||
      typeof request_id !== 'string' ||
      !/^0x[0-9a-f]{64}$/.test(request_id) ||
      typeof signed_at !== 'string' ||
      !/^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/.test(signed_at) ||
      typeof signature !== 'string' ||
      !/^[0-9a-f]{128}$/.test(signature)
    )
      return null;
    return {
      root_signer_pubkey,
      request_id: request_id as `0x${string}`,
      signed_at: signed_at as `0x${string}`,
      signature,
    };
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

/** Fetch-compatible registration endpoint. The LSP verifies proof signatures and freshness. */
export function createTenantRegistrationHandler(options: TenantRegistrationHandlerOptions) {
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  const error = (status: number, message: string) =>
    Response.json({ error: message }, { status, headers });
  const origin = new URL(options.origin).origin;
  if (origin === 'null') throw new Error('A browser origin is required');

  return async function register(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return Response.json(
        { error: 'Method must be POST' },
        { status: 405, headers: { ...headers, allow: 'POST' } },
      );
    }
    if (request.headers.get('origin') !== origin) return error(403, 'Origin is not allowed');
    if (
      request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
      'application/json'
    ) {
      return error(415, 'Expected application/json');
    }
    const proof = await readProof(request);
    if (!proof) return error(400, 'Invalid registration proof');

    try {
      if (!(await options.authorize(request, proof)))
        return error(403, 'Registration is not authorized');
      const result = await options.registration.register(proof);
      return Response.json(
        {
          tenant: result.tenant,
          access_token: result.access_token,
          expires_at_ms: result.expires_at_ms,
        },
        { headers },
      );
    } catch {
      return error(502, 'Tenant registration failed');
    }
  };
}
