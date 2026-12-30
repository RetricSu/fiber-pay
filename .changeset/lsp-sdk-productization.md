---
"@fiber-pay/lsp": minor
"@fiber-pay/react": minor
---

Productize the Hosted LSP SDK and React integration layer based on dogfooding:

- `@fiber-pay/lsp`: add signer-agnostic plain-CKB funding verification and wallet primitives (`createPlainCkbFundingWallet`, `verifyPlainCkbFundingTransaction`, `buildPlainCkbFundingTerms`, `fetchLspFundingPolicy`, `resolveSecp256k1FundingDep`), add `openChannelAndWait`, `closeChannelAndWait`, and `waitForChannelClosed`, fix `waitForChannel`/`waitForPayment` inline `timeoutMs` handling and add `AbortSignal` support, standardize `FiberLspError` codes across `connectTenant`/`createCkbRpcChainProvider`/`createHttpTenantRegistration`, front-load `parseFiberLspConfig` validation, harden `FileStorage` (concurrent unlock deduplication, key zeroization, ownerless lock recovery), and expand `@fiber-pay/lsp/testing` (`node_info`, `lsp_get_status`, `revokeTokens`, custom handlers).
- `@fiber-pay/lsp/server`: add `createLspRpcProxyHandler` and `createCkbRpcProxyHandler`, and extend `createTenantRegistrationHandler` with multi-origin allowlists, custom authorization rejection status/messages, and `onError` hooks.
- `@fiber-pay/react/lsp`: add `useHostedLspActivity` for channel/payment event reconciliation, balances, and readiness flags (`canTransact`, `canCloseChannel`), and upgrade `useHostedLsp` with precomputed `confirmation.summary`, `tenantId` passthrough, in-session `refreshCredential`, and stable callback references.
