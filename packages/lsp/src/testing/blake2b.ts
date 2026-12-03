/**
 * Minimal BLAKE2b (RFC 7693), sequential mode, for the testing harness.
 * Needed because the canonical LSP tenant id is
 * `blake2b-256(personal="ckb-default-hash", TENANT_ID_DOMAIN || pubkey)`
 * (fnn crates/fiber-types/src/hosted_lsp.rs), and Node's OpenSSL-backed
 * crypto cannot do BLAKE2b with a custom digest size + personalization.
 * Correctness is pinned by a test vector generated from the real SDK WASM.
 */

const MASK = 0xffffffffffffffffn;

const IV = [
  0x6a09e667f3bcc908n,
  0xbb67ae8584caa73bn,
  0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,
  0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn,
  0x5be0cd19137e2179n,
];

const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];

function rotr(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK;
}

function g(v: bigint[], a: number, b: number, c: number, d: number, x: bigint, y: bigint): void {
  v[a] = (v[a] + v[b] + x) & MASK;
  v[d] = rotr(v[d] ^ v[a], 32n);
  v[c] = (v[c] + v[d]) & MASK;
  v[b] = rotr(v[b] ^ v[c], 24n);
  v[a] = (v[a] + v[b] + y) & MASK;
  v[d] = rotr(v[d] ^ v[a], 16n);
  v[c] = (v[c] + v[d]) & MASK;
  v[b] = rotr(v[b] ^ v[c], 63n);
}

function le64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[offset + i]);
  return value;
}

function compress(h: bigint[], block: Uint8Array, t: bigint, last: boolean): void {
  const m: bigint[] = [];
  for (let i = 0; i < 16; i++) m.push(le64(block, i * 8));
  const v = [...h, ...IV];
  v[12] = (v[12] ^ t) & MASK;
  if (last) v[14] = v[14] ^ MASK;
  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r % 10];
    g(v, 0, 4, 8, 12, m[s[0]], m[s[1]]);
    g(v, 1, 5, 9, 13, m[s[2]], m[s[3]]);
    g(v, 2, 6, 10, 14, m[s[4]], m[s[5]]);
    g(v, 3, 7, 11, 15, m[s[6]], m[s[7]]);
    g(v, 0, 5, 10, 15, m[s[8]], m[s[9]]);
    g(v, 1, 6, 11, 12, m[s[10]], m[s[11]]);
    g(v, 2, 7, 8, 13, m[s[12]], m[s[13]]);
    g(v, 3, 4, 9, 14, m[s[14]], m[s[15]]);
  }
  for (let i = 0; i < 8; i++) h[i] = (h[i] ^ v[i] ^ v[i + 8]) & MASK;
}

/** BLAKE2b with a 32-byte digest and optional 16-byte personalization. */
export function blake2b256(data: Uint8Array, person?: string): Uint8Array {
  const h = [...IV];
  // Parameter block: digest_length=32, key_length=0, fanout=1, depth=1.
  h[0] ^= 0x01010020n;
  if (person !== undefined) {
    const p = new Uint8Array(16);
    p.set(new TextEncoder().encode(person).subarray(0, 16));
    h[6] ^= le64(p, 0);
    h[7] ^= le64(p, 8);
  }
  let t = 0n;
  let offset = 0;
  while (data.length - offset > 128) {
    t += 128n;
    compress(h, data.subarray(offset, offset + 128), t, false);
    offset += 128;
  }
  const lastBlock = new Uint8Array(128);
  lastBlock.set(data.subarray(offset));
  t += BigInt(data.length - offset);
  compress(h, lastBlock, t, true);
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    for (let b = 0; b < 8; b++) out[i * 8 + b] = Number((h[i] >> BigInt(b * 8)) & 0xffn);
  }
  return out;
}

/** Domain separator from fnn crates/fiber-types/src/hosted_lsp.rs. */
export const TENANT_ID_DOMAIN = 'fiber-hosted-lsp-tenant-id/v1';

/** Derive the canonical LSP tenant id for a compressed RootSigner pubkey. */
export function tenantIdFromRootSignerPubkey(pubkey: string): string {
  const pub = Buffer.from(pubkey, 'hex');
  const input = Buffer.concat([Buffer.from(TENANT_ID_DOMAIN, 'ascii'), pub]);
  return Buffer.from(blake2b256(input, 'ckb-default-hash')).toString('hex');
}
