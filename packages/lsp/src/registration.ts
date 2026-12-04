import type { RegisterLspTenantResult, TenantRegistration } from 'fiber-lsp-sdk';
import { debugRegisterTenant, FiberLspError } from 'fiber-lsp-sdk';

export interface HttpTenantRegistrationOptions {
  /** Your backend endpoint that accepts `RegisterLspTenantParams` as JSON. */
  url: string;
  /** Extra headers, e.g. the app session credential identifying the user. */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  fetch?: typeof fetch;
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
  return {
    async register(params): Promise<RegisterLspTenantResult> {
      const headers =
        typeof options.headers === 'function' ? await options.headers() : options.headers;
      const response = await fetchImpl(options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(params),
      });
      if (!response.ok) {
        throw new FiberLspError(
          'NETWORK',
          `Tenant registration endpoint returned HTTP ${response.status}`,
        );
      }
      const result = (await response.json()) as RegisterLspTenantResult;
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
