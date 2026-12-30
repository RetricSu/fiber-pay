import type { RegisterLspTenantResult, TenantRegistration } from 'fiber-lsp-sdk';
import { debugRegisterTenant, FiberLspError } from 'fiber-lsp-sdk';

export interface HttpTenantRegistrationOptions {
  /** Your backend endpoint that accepts `RegisterLspTenantParams` as JSON. */
  url: string;
  /** Extra headers, e.g. the app session credential identifying the user. */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Request timeout in milliseconds. Default 15_000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ERROR_DETAIL_CHARS = 256;

async function readErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const raw = (await response.text()).trim();
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed?.error === 'string' && parsed.error.trim()) {
        return parsed.error.trim().slice(0, MAX_ERROR_DETAIL_CHARS);
      }
      if (typeof parsed?.message === 'string' && parsed.message.trim()) {
        return parsed.message.trim().slice(0, MAX_ERROR_DETAIL_CHARS);
      }
    } catch {
      // Plain-text error body; fall through.
    }
    return raw.slice(0, MAX_ERROR_DETAIL_CHARS);
  } catch {
    return undefined;
  }
}

/**
 * Tenant registration against your own backend over plain JSON HTTP.
 *
 * The backend receives the SDK-generated registration proof
 * (`RegisterLspTenantParams` — all fields JSON-safe), binds the tenant to the
 * authenticated user, requests a tenant access token from the LSP operator
 * with its privileged credential, and returns `RegisterLspTenantResult`.
 * This mirrors the production flow in the upstream integration guide.
 */
export function createHttpTenantRegistration(
  options: HttpTenantRegistrationOptions,
): TenantRegistration {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new FiberLspError('INVALID_ARGUMENT', 'timeoutMs must be a positive finite number');
  }
  return {
    async register(params): Promise<RegisterLspTenantResult> {
      const headers =
        typeof options.headers === 'function' ? await options.headers() : options.headers;
      const signal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetchImpl(options.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(params),
          signal,
        });
      } catch (error) {
        if (error instanceof FiberLspError) throw error;
        throw new FiberLspError(
          'NETWORK',
          `Tenant registration request failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if (!response.ok) {
        const detail = await readErrorDetail(response);
        const code = response.status === 401 || response.status === 403 ? 'AUTH' : 'NETWORK';
        throw new FiberLspError(
          code,
          detail
            ? `Tenant registration endpoint returned HTTP ${response.status}: ${detail}`
            : `Tenant registration endpoint returned HTTP ${response.status}`,
        );
      }
      let result: RegisterLspTenantResult;
      try {
        result = (await response.json()) as RegisterLspTenantResult;
      } catch (error) {
        if (signal.aborted) {
          throw new FiberLspError(
            'NETWORK',
            'Tenant registration request timed out while reading response',
            { cause: error },
          );
        }
        throw new FiberLspError('VERIFICATION', 'Malformed registration response: invalid JSON', {
          cause: error,
        });
      }
      if (
        typeof result?.access_token !== 'string' ||
        typeof result?.tenant?.tenant_id !== 'string'
      ) {
        throw new FiberLspError(
          'VERIFICATION',
          'Malformed registration response: expected { tenant, access_token, expires_at_ms }',
        );
      }
      return result;
    },
  };
}

export interface OperatorTenantRegistrationOptions {
  /** The LSP operator node's RPC URL. */
  rpcUrl: string;
  /** The privileged operator token. Never ship this in a client app. */
  token: string | (() => string | Promise<string>);
  fetch?: typeof fetch;
}

/**
 * Direct tenant registration with the LSP operator token.
 *
 * Intended for devnet/testnet development and operator-run tooling where the
 * app IS the backend — it skips building a registration service entirely.
 * Do not embed the operator token in end-user clients; use
 * `createHttpTenantRegistration` there.
 */
export function createOperatorTenantRegistration(
  options: OperatorTenantRegistrationOptions,
): TenantRegistration {
  return {
    register(params) {
      return Promise.resolve(
        typeof options.token === 'function' ? options.token() : options.token,
      ).then((token) =>
        debugRegisterTenant({
          rpcUrl: options.rpcUrl,
          token: token.trim(),
          params,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        }),
      );
    },
  };
}
