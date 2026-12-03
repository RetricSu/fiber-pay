import { FiberLspError } from 'fiber-lsp-sdk';

/** 1 CKB = 10^8 shannons. All SDK amounts are bigint shannons. */
export const SHANNONS_PER_CKB = 100_000_000n;

/** Largest on-chain capacity: u64 max shannons. */
export const MAX_SHANNONS = 0xffffffffffffffffn;

/**
 * Convert a CKB amount to shannons. Input is CKB, not shannons: a decimal
 * string ("1.5") or a bigint (whole CKB). `number` is deliberately NOT
 * accepted — floats like 1e-7 stringify to exponent notation and large
 * values lose integer precision, so callers must pass exact strings.
 */
export function ckbToShannons(amount: string | bigint): bigint {
  if (typeof amount === 'number') {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      'Pass CKB amounts as decimal strings or bigint, never as number (precision)',
    );
  }
  const text = typeof amount === 'string' ? amount.trim() : String(amount);
  if (!/^\d+(\.\d{1,8})?$/.test(text)) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      `Invalid CKB amount ${JSON.stringify(text)}: expected a non-negative decimal with up to 8 decimals`,
    );
  }
  const [whole, frac = ''] = text.split('.');
  const shannons = BigInt(whole) * SHANNONS_PER_CKB + BigInt(`${frac}00000000`.slice(0, 8));
  if (shannons > MAX_SHANNONS) {
    throw new FiberLspError(
      'INVALID_ARGUMENT',
      `CKB amount ${text} exceeds the u64 capacity range`,
    );
  }
  return shannons;
}

/** Format shannons as a CKB decimal string (trailing zeros trimmed). */
export function shannonsToCkb(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / SHANNONS_PER_CKB;
  const frac = (abs % SHANNONS_PER_CKB).toString().padStart(8, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}
