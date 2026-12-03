import { FiberLspError } from 'fiber-lsp-sdk';

/** 1 CKB = 10^8 shannons. All SDK amounts are bigint shannons. */
export const SHANNONS_PER_CKB = 100_000_000n;

/**
 * Convert a CKB amount to shannons. Accepts bigint/integer shannon counts is
 * NOT the job of this helper — input is CKB: a decimal string ("1.5"), a
 * number (must be a safe integer number of shannons after conversion), or a
 * bigint (whole CKB).
 */
export function ckbToShannons(amount: string | number | bigint): bigint {
  const text = typeof amount === 'string' ? amount.trim() : String(amount);
  if (!/^\d+(\.\d{1,8})?$/.test(text)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      `Invalid CKB amount ${JSON.stringify(text)}: expected a non-negative decimal with up to 8 decimals`,
    );
  }
  const [whole, frac = ''] = text.split('.');
  return BigInt(whole) * SHANNONS_PER_CKB + BigInt(`${frac}00000000`.slice(0, 8));
}

/** Format shannons as a CKB decimal string (trailing zeros trimmed). */
export function shannonsToCkb(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / SHANNONS_PER_CKB;
  const frac = (abs % SHANNONS_PER_CKB).toString().padStart(8, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}
