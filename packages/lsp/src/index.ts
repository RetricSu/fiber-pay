/**
 * `@fiber-pay/lsp` — Experimental Fiber Hosted LSP client for fiber-pay.
 *
 * Wraps `fiber-lsp-sdk` (tenant-side SDK for Fiber Hosted LSP) and adds the
 * pieces real apps need but upstream does not ship: persistent Node.js
 * storage (`FileStorage`), tenant session bootstrap (`connectTenant`),
 * registration transports (HTTP backend / direct operator token), a JSON
 * config codec, and a ready-made CKB JSON-RPC `ChainProvider`.
 * Node.js-only pieces live in subpath entries: `FileStorage` under
 * `@fiber-pay/lsp/node` and the mock LSP node under `@fiber-pay/lsp/testing`,
 * so browser bundles never pull in node builtins.
 *
 * WARNING: upstream targets fnn v0.11.0-rc1 Hosted LSP. That node release is
 * a release candidate intended for devnet/testnet evaluation only. Do not use
 * this package with mainnet funds.
 */

import type { FiberLspError } from 'fiber-lsp-sdk';

export * from 'fiber-lsp-sdk';

/** Union of structured error codes carried by `FiberLspError.code`. */
export type FiberLspErrorCode = FiberLspError['code'];
export { ckbToShannons, MAX_SHANNONS, SHANNONS_PER_CKB, shannonsToCkb } from './amounts.js';
export type { CkbRpcChainProviderOptions } from './chain-provider.js';
export { createCkbRpcChainProvider } from './chain-provider.js';
export type { FiberLspConfigJson } from './config.js';
export { parseFiberLspConfig, toFiberLspConfigJson } from './config.js';
export type { ConfirmationSummary, DescribeConfirmationOptions } from './confirmation.js';
export { describeConfirmation } from './confirmation.js';
export type { CreateFiberLspOptions } from './factory.js';
export { createFiberLsp } from './factory.js';
export type {
  FetchLspFundingPolicyOptions,
  LspFundingPolicy,
  LspFundingPolicyJson,
  PlainCkbFundingTermsOptions,
  PlainCkbFundingWalletOptions,
  ResolvedSecp256k1FundingDep,
  ResolveSecp256k1FundingDepOptions,
  VerifiedPlainCkbFunding,
  VerifyPlainCkbFundingOptions,
} from './funding.js';
export {
  buildPlainCkbFundingTerms,
  createPlainCkbFundingWallet,
  DEFAULT_COMMITMENT_DELAY_EPOCH,
  DEFAULT_FUNDING_FEE_RATE,
  DEFAULT_MAX_FUNDING_FEE,
  fetchLspFundingPolicy,
  parseLspFundingPolicy,
  resolveSecp256k1FundingDep,
  sameScript,
  toLspFundingPolicyJson,
  verifyPlainCkbFundingTransaction,
} from './funding.js';
export type {
  HttpTenantRegistrationOptions,
  OperatorTenantRegistrationOptions,
} from './registration.js';
export {
  createHttpTenantRegistration,
  createOperatorTenantRegistration,
} from './registration.js';
export type { ConnectTenantOptions, TenantSession } from './session.js';
export { connectTenant } from './session.js';
export type {
  CreateInvoiceAndWaitOptions,
  OpenChannelAndWaitOptions,
  PayInvoiceAndWaitOptions,
  WaitForChannelOptions,
  WaitForPaymentOptions,
  WaitOptions,
} from './waiters.js';
export {
  closeChannelAndWait,
  createInvoiceAndWait,
  openChannelAndWait,
  payInvoiceAndWait,
  waitForChannel,
  waitForChannelClosed,
  waitForChannelReady,
  waitForPayment,
} from './waiters.js';

/** Upstream fnn release this package's LSP protocol support targets. */
export const LSP_TARGET_FNN_VERSION = 'v0.11.0-rc1';

/** Pinned `fiber-lsp-sdk` version this package wraps. */
export const LSP_SDK_VERSION = '0.1.1';

/**
 * Deployment status of the Hosted LSP protocol this package speaks.
 * `mainnetReady` stays false until upstream ships a stable fnn with LSP.
 */
export const LSP_TARGET = {
  fnn: LSP_TARGET_FNN_VERSION,
  sdk: LSP_SDK_VERSION,
  networks: ['devnet', 'testnet'] as const,
  mainnetReady: false,
  experimental: true,
} as const;
