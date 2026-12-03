import { describe, expect, it } from 'vitest';
import { ckbToShannons, shannonsToCkb } from '../src/amounts.js';

describe('ckbToShannons', () => {
  it('converts whole and decimal CKB', () => {
    expect(ckbToShannons('1')).toBe(100_000_000n);
    expect(ckbToShannons('1.5')).toBe(150_000_000n);
    expect(ckbToShannons('0.00000001')).toBe(1n);
    expect(ckbToShannons('1000')).toBe(100_000_000_000n);
    expect(ckbToShannons(3n)).toBe(300_000_000n);
  });

  it('rejects malformed amounts', () => {
    for (const bad of ['-1', '1.', '.5', '1.123456789', 'abc', '1e8', '']) {
      expect(() => ckbToShannons(bad), bad).toThrow();
    }
  });

  it('rejects number inputs outright (precision)', () => {
    for (const bad of [1e-7, 1e20, 0.1, 5]) {
      expect(() => ckbToShannons(bad as unknown as string), String(bad)).toThrow();
    }
  });

  it('enforces the u64 capacity bound', () => {
    expect(ckbToShannons('184467440737.09551615')).toBe(0xffffffffffffffffn);
    expect(() => ckbToShannons('184467440737.09551616')).toThrow();
    expect(() => ckbToShannons('99999999999999999999')).toThrow();
  });
});

describe('shannonsToCkb', () => {
  it('formats with trimmed decimals', () => {
    expect(shannonsToCkb(100_000_000n)).toBe('1');
    expect(shannonsToCkb(150_000_000n)).toBe('1.5');
    expect(shannonsToCkb(1n)).toBe('0.00000001');
    expect(shannonsToCkb(0n)).toBe('0');
    expect(shannonsToCkb(-50_000_000n)).toBe('-0.5');
  });

  it('round-trips', () => {
    for (const text of ['1', '0.5', '123.00000001', '999999']) {
      expect(shannonsToCkb(ckbToShannons(text))).toBe(text.replace(/\.?0+$/, '') || '0');
    }
  });
});
