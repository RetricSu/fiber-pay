import type {
  FiberLspClient,
  FiberLspConfig,
  fiberlsp,
  TenantInfo,
  TenantRegistration,
} from 'fiber-lsp-sdk';

export interface ConnectTenantOptions {
  fiberLsp: FiberLspConfig;
  registration: TenantRegistration;
  /**
   * Tenant to restore. When omitted, an existing tenant bound to the same
   * LSP node and network is reused; otherwise a new tenant is registered.
   */
  tenantId?: string;
}

export interface TenantSession {
  tenant: TenantInfo;
  client: FiberLspClient;
  /** True when an existing tenant was restored instead of newly registered. */
  restored: boolean;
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
  const existing = options.tenantId
    ? tenants.find((t) => t.tenantId === options.tenantId)
    : tenants.find(
        (t) =>
          t.fiberLsp.rpcUrl === options.fiberLsp.rpcUrl &&
          t.fiberLsp.nodePublicKey === options.fiberLsp.nodePublicKey &&
          t.fiberLsp.network.currency === options.fiberLsp.network.currency,
      );

  if (options.tenantId && !existing) {
    // Explicit tenant that is not in storage: fall through to fresh setup,
    // which will adopt the id only if the record exists — so fail clearly.
    throw new Error(`Unknown tenantId ${options.tenantId}: not found in storage`);
  }

  const tenant = existing
    ? await lsp.setup({
        tenantId: existing.tenantId,
        fiberLsp: options.fiberLsp,
        registration: options.registration,
        // Expired/invalid credentials are refreshed in place, keeping the
        // tenant identity, channels, and history.
        refresh: existing.credentialStatus !== 'available',
      })
    : await lsp.setup({ fiberLsp: options.fiberLsp, registration: options.registration });

  return { tenant, client: lsp.createClient(tenant.tenantId), restored: existing !== undefined };
}
