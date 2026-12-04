import type { ConfirmationRequest, Script } from 'fiber-lsp-sdk';
import { shannonsToCkb } from './amounts.js';

export interface ConfirmationSummary {
  title: string;
  fields: readonly { label: string; value: string }[];
  warning: string;
}

export interface DescribeConfirmationOptions {
  lspPublicKey?: string;
  /** The app may identify a known CKB channel. Unidentified balances use base units. */
  commitmentAsset?: 'ckb';
}

const ckb = (amount: bigint) => `${shannonsToCkb(amount)} CKB`;
const asset = (amount: bigint, udt?: Script | null) =>
  udt ? `${amount} token base units` : ckb(amount);
const script = (value: Script) => `${value.code_hash} / ${value.hash_type} / ${value.args}`;

/** Display values supplied by the verifier. Raw signing bytes and credentials are omitted. */
export function describeConfirmation(
  request: ConfirmationRequest,
  options: DescribeConfirmationOptions = {},
): ConfirmationSummary {
  const fields: { label: string; value: string }[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value) fields.push({ label, value });
  };
  add('Channel', request.channelId);
  add('Operation', request.operationId);
  add('Hosted LSP', options.lspPublicKey);

  switch (request.kind) {
    case 'openChannel': {
      const { terms } = request.details;
      add('Your contribution', asset(terms.fundingAmount, terms.udtTypeScript));
      add('LSP contribution', asset(terms.remoteFundingAmount, terms.udtTypeScript));
      add('Maximum funding fee', ckb(terms.maxFundingFee));
      add('Maximum CKB debit', ckb(terms.maxWalletDebit));
      add('Funding fee rate', `${terms.fundingFeeRate} shannons / kB`);
      add('Refund lock', script(terms.shutdownScript));
      if (terms.udtTypeScript) add('Token script', script(terms.udtTypeScript));
      return {
        title: 'Open channel',
        fields,
        warning: 'Funding locks your contribution on chain until the channel closes.',
      };
    }
    case 'closeChannel': {
      const { fee, localAmount, remoteAmount, shutdownScript, udtTypeScript } = request.details;
      add('Your balance before fees', asset(localAmount, udtTypeScript));
      add('LSP balance before fees', asset(remoteAmount, udtTypeScript));
      add('Cooperative close fee', ckb(fee));
      add('Refund lock', script(shutdownScript));
      if (udtTypeScript) add('Token script', script(udtTypeScript));
      return {
        title: 'Close channel',
        fields,
        warning:
          'The channel stops carrying payments. Refunds become available after on-chain confirmation.',
      };
    }
    case 'payInvoice': {
      const { invoice, amount, feeBudget } = request.details;
      add('Payee', invoice.payeePublicKey);
      add('Payment hash', invoice.paymentHash);
      add('Amount', asset(amount, invoice.udtTypeScript));
      add('Maximum routing fee', asset(feeBudget, invoice.udtTypeScript));
      add('Maximum total', asset(amount + feeBudget, invoice.udtTypeScript));
      if (invoice.udtTypeScript) add('Token script', script(invoice.udtTypeScript));
      return {
        title: 'Pay invoice',
        fields,
        warning: 'Check the payee and amount. A settled payment is irreversible.',
      };
    }
    case 'keysend': {
      const { targetPublicKey, amount, feeBudget, udtTypeScript } = request.details;
      add('Payee', targetPublicKey);
      add('Amount', asset(amount, udtTypeScript));
      add('Maximum routing fee', asset(feeBudget, udtTypeScript));
      if (udtTypeScript) add('Token script', script(udtTypeScript));
      return {
        title: 'Send direct payment',
        fields,
        warning: 'Check the destination public key. A settled payment is irreversible.',
      };
    }
    case 'sign': {
      const { requestId, review } = request.details;
      add('Signing request', requestId);
      if (typeof review?.intent === 'string') add('Verified intent', review.intent);
      if (typeof review?.warnings === 'string' && review.warnings !== '[]') {
        add('Signer warnings', review.warnings);
      }
      const commitment = review?.commitment;
      if (commitment && typeof commitment === 'object') {
        const values = commitment as Record<string, unknown>;
        for (const [key, label] of [
          ['previousLocalAmount', 'Previous wallet balance'],
          ['localAmount', 'Proposed wallet balance'],
          ['remoteAmount', 'Proposed LSP balance'],
        ] as const) {
          const value = values[key];
          // Upstream's signing review carries no asset discriminator.
          if (typeof value === 'string' && /^0x[0-9a-f]+$/.test(value)) {
            const balance = BigInt(value);
            add(
              label,
              options.commitmentAsset === 'ckb' ? ckb(balance) : `${balance} channel base units`,
            );
          }
        }
      }
      return {
        title: 'Sign channel update',
        fields,
        warning:
          'Approve only if this update matches the channel activity you expect. A declined update can pause recovery.',
      };
    }
  }
}
