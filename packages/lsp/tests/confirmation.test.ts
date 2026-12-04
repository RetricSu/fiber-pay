import type { ConfirmationRequest, ParsedInvoice } from 'fiber-lsp-sdk';
import { describe, expect, it } from 'vitest';
import { describeConfirmation } from '../src/confirmation.js';

const tenantId = 'tenant';
const channelId = '0xabc';
const invoice: ParsedInvoice = {
  amount: 500_000_000n,
  paymentHash: '0xabcd',
  payeePublicKey: 'payee',
  currency: 'Fibd',
  timestamp: 0,
  expiresAt: 600_000,
  expirySeconds: 600,
  hashAlgorithm: 'ckb_hash',
  udtTypeScript: null,
  finalTlcExpiryDelta: 0,
  allowMpp: false,
  trampolineHint: null,
  description: null,
  signed: true,
};

describe('describeConfirmation', () => {
  it('formats exact CKB amounts and separates payment recipient from the LSP', () => {
    const summary = describeConfirmation(
      {
        kind: 'payInvoice',
        tenantId,
        channelId,
        details: { invoice, amount: 500_000_000n, maxFeeRate: 5n, feeBudget: 2_500_000n },
      },
      { lspPublicKey: 'host' },
    );
    expect(summary.title).toBe('Pay invoice');
    expect(summary.fields).toEqual(
      expect.arrayContaining([
        { label: 'Channel', value: channelId },
        { label: 'Payee', value: 'payee' },
        { label: 'Hosted LSP', value: 'host' },
        { label: 'Maximum routing fee', value: '0.025 CKB' },
        { label: 'Maximum total', value: '5.025 CKB' },
      ]),
    );
  });

  it('only labels commitment balances as CKB with an explicit CKB channel', () => {
    const request: ConfirmationRequest = {
      kind: 'sign',
      tenantId,
      channelId,
      details: {
        requestId: '0x01',
        review: { signingMessage: 'do-not-display', commitment: { localAmount: '0x5f5e100' } },
      },
    };
    const raw = describeConfirmation(request);
    expect(raw.fields).toContainEqual({
      label: 'Proposed wallet balance',
      value: '100000000 channel base units',
    });
    expect(JSON.stringify(raw)).not.toContain('do-not-display');
    expect(describeConfirmation(request, { commitmentAsset: 'ckb' }).fields).toContainEqual({
      label: 'Proposed wallet balance',
      value: '1 CKB',
    });
  });
});
