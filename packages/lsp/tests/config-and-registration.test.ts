import type { RegisterLspTenantParams } from 'fiber-lsp-sdk';
import { describe, expect, it } from 'vitest';
import {
  type FiberLspConfigJson,
  parseFiberLspConfig,
  toFiberLspConfigJson,
} from '../src/config.js';
import { createHttpTenantRegistration } from '../src/registration.js';

const VALID_CONFIG: FiberLspConfigJson = {
  rpcUrl: 'https://lsp.example/rpc',
  wsUrl: 'wss://lsp.example/ws',
  nodePublicKey: `02${'ab'.repeat(32)}`,
  network: {
    currency: 'Fibt',
    fundingLock: { code_hash: `0x${'11'.repeat(32)}`, hash_type: 'type', args: '0x' },
    commitmentLock: { code_hash: `0x${'22'.repeat(32)}`, hash_type: 'type', args: '0x' },
    commitmentCellDeps: 1,
    epochDurationMs: 4000,
    minimumShutdownFee: '0x3e8',
    fundingCellDeps: [],
  },
};

const PROOF: RegisterLspTenantParams = {
  root_signer_pubkey: `02${'11'.repeat(32)}`,
  request_id: `0x${'22'.repeat(32)}`,
  signed_at: '0x1',
  signature: '33'.repeat(64),
};

describe('parseFiberLspConfig / toFiberLspConfigJson', () => {
  it('round-trips valid configs and revives minimumShutdownFee bigint', () => {
    const parsed = parseFiberLspConfig(VALID_CONFIG);
    expect(parsed.network.minimumShutdownFee).toBe(1000n);
    expect(toFiberLspConfigJson(parsed)).toEqual(VALID_CONFIG);
  });

  it('front-loads validation errors for malformed configs', () => {
    expect(() =>
      parseFiberLspConfig({ ...VALID_CONFIG, rpcUrl: 'ftp://lsp.example' }),
    ).toThrow(/rpcUrl/);
    expect(() =>
      parseFiberLspConfig({ ...VALID_CONFIG, wsUrl: 'wss://lsp.example/ws?token=secret' }),
    ).toThrow(/wsUrl/);
    expect(() =>
      parseFiberLspConfig({ ...VALID_CONFIG, nodePublicKey: 'not-a-pubkey' }),
    ).toThrow(/nodePublicKey/);
    expect(() =>
      parseFiberLspConfig({ ...VALID_CONFIG, nodePublicKey: `02${'AB'.repeat(32)}` }),
    ).toThrow(/nodePublicKey/);
    expect(() =>
      parseFiberLspConfig({
        ...VALID_CONFIG,
        network: { ...VALID_CONFIG.network, currency: 'Invalid' as never },
      }),
    ).toThrow(/currency/);
    expect(() =>
      parseFiberLspConfig({
        ...VALID_CONFIG,
        network: {
          ...VALID_CONFIG.network,
          fundingLock: { ...VALID_CONFIG.network.fundingLock, args: '0x1234' },
        },
      }),
    ).toThrow(/fundingLock\.args/);
    expect(() =>
      parseFiberLspConfig({
        ...VALID_CONFIG,
        network: { ...VALID_CONFIG.network, minimumShutdownFee: '1000' },
      }),
    ).toThrow(/minimumShutdownFee/);
  });
});

describe('createHttpTenantRegistration', () => {
  it('surfaces JSON error details from the registration endpoint and maps 401/403 to AUTH', async () => {
    const reg = createHttpTenantRegistration({
      url: 'https://app.example/api/lsp/register',
      fetch: (async () =>
        Response.json({ error: 'Invalid enrollment code' }, { status: 403 })) as typeof fetch,
    });
    await expect(reg.register(PROOF)).rejects.toMatchObject({
      code: 'AUTH',
      message: expect.stringContaining('Invalid enrollment code'),
    });
  });

  it('maps 5xx errors to NETWORK while keeping server error context', async () => {
    const reg = createHttpTenantRegistration({
      url: 'https://app.example/api/lsp/register',
      fetch: (async () =>
        Response.json({ error: 'Upstream unavailable' }, { status: 502 })) as typeof fetch,
    });
    await expect(reg.register(PROOF)).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringContaining('Upstream unavailable'),
    });
  });

  it('rejects non-positive timeoutMs upfront and classifies malformed JSON as VERIFICATION', async () => {
    expect(() =>
      createHttpTenantRegistration({ url: 'https://app.example/register', timeoutMs: 0 }),
    ).toThrow(/timeoutMs/);

    const malformed = createHttpTenantRegistration({
      url: 'https://app.example/register',
      fetch: (async () => new Response('not-json', { status: 200 })) as typeof fetch,
    });
    await expect(malformed.register(PROOF)).rejects.toMatchObject({ code: 'VERIFICATION' });
  });
});
