---
"@fiber-pay/lsp": minor
"@fiber-pay/react": minor
---

Productize the Hosted LSP SDK and React integration layer based on dogfooding:

- `@fiber-pay/lsp`: add signer-agnostic plain-CKB funding verification and wallet primitives (`createPlainCkbFundingWallet`, `verifyPlainCkbFundingTransaction`, `buildPlainCkbFundingTerms`, `fetchLspFundingPolicy`, `resolveSecp256k1FundingDep`, with `counterpartyCellDeps` for non-secp256k1 user wallets), add `openChannelAndWait`, `closeChannelAndWait`, `createInvoiceAndWait`, `payInvoiceAndWait`, and `waitForChannelClosed`, fix `waitForChannel`/`waitForPayment` inline `timeoutMs` handling and add `AbortSignal` support, export `FiberLspErrorCode`, standardize `FiberLspError` codes across `connectTenant`/`createCkbRpcChainProvider`/`createHttpTenantRegistration`, front-load `parseFiberLspConfig` validation, harden `FileStorage` (concurrent unlock deduplication, key zeroization, ownerless lock recovery), and expand `@fiber-pay/lsp/testing` (`node_info`, `lsp_get_status`, `revokeTokens`, custom handlers).
- `@fiber-pay/lsp/server`: add `createLspRpcProxyHandler` and `createCkbRpcProxyHandler`, add opt-in `cors` / `corsAllowHeaders` support (same-origin POST by default), and extend `createTenantRegistrationHandler` with multi-origin allowlists, custom authorization rejection status/messages, and `onError` hooks.
- `@fiber-pay/react/lsp`: add `useHostedLspActivity` (accepting `{ client, connected }` or directly `useHostedLspActivity(hosted)`) for sequential channel/payment reconciliation, balances, and readiness flags (`canTransact`, `canCloseChannel`), and upgrade `useHostedLsp` with exported `UseHostedLspResult`, structured `errorCode`, precomputed `confirmation.summary`, `tenantId` passthrough, in-session `refreshCredential`, and stable callback references.
