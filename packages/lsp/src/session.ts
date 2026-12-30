import type {
  FiberLspClient,
  FiberLspConfig,
  fiberlsp,
  TenantInfo,
  TenantRegistration,
} from 'fiber-lsp-sdk';
import { FiberLspError } from 'fiber-lsp-sdk';

export interface ConnectTenantOptions {
  fiberLsp: FiberLspConfig;
  registration: TenantRegistration;
  /**
   * Tenant to restore. When omitted, the stored tenant bound to the same LSP
   * (rpcUrl + nodePublicKey + canonical network) is reused; if several match,
   * an explicit tenantId is required. Otherwise a new tenant is registered.
   */
  tenantId?: string;
  /**
   * Force credential re-registration even when the stored tenant reports
   * `credentialStatus === 'available'` (for example after token revocation).
   */
  forceRefresh?: boolean;
}

export interface TenantSession {
  tenant: TenantInfo;
  client: FiberLspClient;
  /** True when an existing tenant was restored instead of newly registered. */
  restored: boolean;
  /** Alias for `client.cleanup()`. Also wired to `Symbol.asyncDispose` when supported. */
  close(): Promise<void>;
}

/**
 * Structural comparison mirroring the SDK's `sameLspBinding`, including
 * BigInt values and unordered object fields. wsUrl is deliberately excluded:
 * the SDK treats it as a replaceable transport, not part of the binding.
 */
function canonical(value: unknown): string | undefined {
  if (typeof value === 'bigint') return JSON.stringify(`0x${value.toString(16)}`);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(',')}}`;
}

function sameLspBinding(saved: FiberLspConfig, supplied: FiberLspConfig): boolean {
  return (
    saved.rpcUrl === supplied.rpcUrl &&
    saved.nodePublicKey === supplied.nodePublicKey &&
    canonical(saved.network) === canonical(supplied.network)
  );
}

/**
 * One-call tenant session bootstrap: restore an existing tenant (refreshing
 * its credential when required) or register a new one, then create the
 * client whose background recovery resumes unfinished operations.
 *
 * This packages the listTenants → match → setup/refresh → createClient dance
 * every consuming app otherwise re-implements.
 */
export async function connectTenant(
  lsp: fiberlsp,
  options: ConnectTenantOptions,
): Promise<TenantSession> {
  const tenants = await lsp.listTenants();
  let existing: TenantInfo | undefined;
  if (options.tenantId) {
    existing = tenants.find((t) => t.tenantId === options.tenantId);
    if (!existing) {
      throw new FiberLspError(
        'NOT_FOUND',
        `Unknown tenantId ${options.tenantId}: not found in storage`,
      );
    }
  } else {
    const matches = tenants.filter((t) => sameLspBinding(t.fiberLsp, options.fiberLsp));
    if (matches.length > 1) {
      throw new FiberLspError(
        'CONFLICT',
        `Multiple stored tenants match this LSP binding (${matches
          .map((t) => t.tenantId)
          .join(', ')}); pass an explicit tenantId`,
      );
    }
    existing = matches[0];
  }

  if (existing && !sameLspBinding(existing.fiberLsp, options.fiberLsp)) {
    // Validate BEFORE any mutation (setWebSocketUrl): a conflicting request
    // must fail without leaving side effects on the stored tenant.
    throw new FiberLspError(
      'CONFLICT',
      `Tenant ${existing.tenantId} is bound to a different LSP or network; ` +
        'a tenant cannot change its LSP or network',
    );
  }

  if (existing && existing.fiberLsp.wsUrl !== options.fiberLsp.wsUrl) {
    // wsUrl is a replaceable transport, not part of the tenant binding.
    await lsp.setWebSocketUrl(existing.tenantId, options.fiberLsp.wsUrl);
  }

  const tenant = existing
    ? await lsp.setup({
        tenantId: existing.tenantId,
        fiberLsp: options.fiberLsp,
        registration: options.registration,
        // Expired/invalid credentials are refreshed in place, keeping the
        // tenant identity, channels, and history.
        refresh: options.forceRefresh === true || existing.credentialStatus !== 'available',
      })
    : await lsp.setup({ fiberLsp: options.fiberLsp, registration: options.registration });

  const client = lsp.createClient(tenant.tenantId);
  const close = () => client.cleanup();
  const session: TenantSession = {
    tenant,
    client,
    restored: existing !== undefined,
    close,
  };
  const asyncDispose = Reflect.get(Symbol, 'asyncDispose');
  if (typeof asyncDispose === 'symbol') {
    Object.defineProperty(session, asyncDispose, { value: close, enumerable: false });
  }
  return session;
}
