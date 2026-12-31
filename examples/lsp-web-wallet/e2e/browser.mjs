import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const live = process.argv.includes('--live');
const origin = process.env.LSP_WALLET_TEST_ORIGIN ?? 'http://127.0.0.1:5178';
const enrollment = process.env.LSP_ENROLLMENT_CODE ?? 'local-mock-enroll';
const password = 'e2e-wallet-local-password';
const artifacts = process.env.LSP_WALLET_ARTIFACTS;
const execute = promisify(execFile);
const configResponse = await fetch(new URL('/api/wallet/config', origin));
assert.equal(configResponse.status, 200);
const config = await configResponse.json();
assert.equal(!!config.funding, live, 'Preview must run in the matching mode');
if (live) {
  assert.equal(config.lsp.network.currency, 'Fibd', 'The automated funding journey is devnet-only');
  assert.ok(
    config.confirmationTimeoutMs <= 10_000,
    'Start live preview with LSP_CONFIRMATION_TIMEOUT_MS=6000 to check expiration',
  );
}
if (artifacts) await mkdir(artifacts, { recursive: true });

const browser = await chromium.launch({
  ...(process.env.LSP_BROWSER_CHANNEL ? { channel: process.env.LSP_BROWSER_CHANNEL } : {}),
});
const snapshots = new Map();
const browserErrors = [];
let wasmFetched = false;

async function pageForWallet() {
  const context = await browser.newContext();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const requests = [];
  snapshots.set(page, requests);
  const recordRpc = ({ method, params }) => {
    if (method) requests.push(method);
    if (method === 'new_invoice' && params?.[0]?.expiry === '0x12c') {
      requests.push('newInvoiceWithFiveMinuteExpiry');
    }
  };
  page.on('pageerror', (error) => browserErrors.push(error.message));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (
      url.pathname.includes('fiber_lsp_sdk_wasm_bg') &&
      url.pathname.endsWith('.wasm') &&
      response.ok() &&
      response.headers()['content-type']?.includes('application/wasm')
    )
      wasmFetched = true;
  });
  page.on('request', (request) => {
    if (request.url().endsWith('/api/lsp/rpc')) recordRpc(request.postDataJSON());
  });
  page.on('websocket', (socket) => {
    const subscriptions = new Set();
    socket.on('framesent', ({ payload }) => {
      try {
        const rpc = JSON.parse(String(payload));
        const { id, method, params } = rpc;
        recordRpc(rpc);
        if (method === 'subscribe' && params?.[0] === 'channel_signing') subscriptions.add(id);
      } catch {
        // Non-JSON messages cannot count as Fiber RPC.
      }
    });
    socket.on('framereceived', ({ payload }) => {
      try {
        const { id, result } = JSON.parse(String(payload));
        if (
          subscriptions.delete(id) &&
          (typeof result === 'number' || typeof result === 'string')
        ) {
          requests.push('signingSubscriptionAccepted');
        }
      } catch {
        // Ignore unrelated frames.
      }
    });
  });
  await page.addInitScript(() => {
    window.walletTestSockets = new Set();
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      #paymentWithoutReply;

      constructor(url, protocols) {
        super(url, protocols);
        window.walletTestSockets.add(this);
        this.addEventListener('close', () => window.walletTestSockets.delete(this));
        this.addEventListener('message', (event) => {
          if (this.#paymentWithoutReply === undefined || typeof event.data !== 'string') return;
          const response = JSON.parse(event.data);
          if (response.id !== this.#paymentWithoutReply) return;
          this.#paymentWithoutReply = undefined;
          window.walletTestHeldPayment = response.result?.payment_hash ?? null;
          // The real fnn response reached Chromium but never reached the SDK listener.
          event.stopImmediatePropagation();
        });
      }

      send(payload) {
        if (window.walletTestHoldPaymentReply && typeof payload === 'string') {
          const { id, method } = JSON.parse(payload);
          if (method === 'send_payment') {
            this.#paymentWithoutReply = id;
            window.walletTestHoldPaymentReply = false;
          }
        }
        super.send(payload);
      }
    };
  });
  await page.goto(origin);
  return page;
}

const sleepBetweenChecksMs = 120;
async function until(description, check, pages = [], timeout = 25_000, approve = false) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    if (approve) {
      for (const page of pages) {
        const button = page.getByRole('button', { name: 'Approve signature', exact: true });
        if (await button.isVisible()) await button.click();
      }
    }
    await delay(sleepBetweenChecksMs);
  }
  const visible = await Promise.all(pages.map((page) => page.locator('body').innerText()));
  throw new Error(`Timed out waiting for ${description}\n${visible.join('\n---\n')}`);
}

async function capture(page, name) {
  if (artifacts) await page.screenshot({ path: join(artifacts, `${name}.png`), fullPage: true });
}

async function unlock(page, code, secret = password) {
  await page.getByLabel('Wallet password').fill(secret);
  if (code) await page.getByLabel('Enrollment code').fill(code);
  await page.getByRole('button', { name: 'Unlock or create wallet' }).click();
}

const connection = (page) => page.getByTestId('connection').textContent();
const connected = async (page) => (await connection(page))?.trim() === 'connected';
const channelRecords = (page) => page.getByRole('list', { name: 'Channel records' });
const paymentRecords = (page) => page.getByRole('list', { name: 'Payment records' });
const ready = (page) => channelRecords(page).getByText('Ready', { exact: true }).isVisible();
const open = (page) => page.getByRole('button', { name: 'Open channel', exact: true }).click();
const dialog = (page) => page.getByRole('dialog');
const count = (page, method) => snapshots.get(page).filter((name) => name === method).length;

async function resume(page) {
  await page.getByRole('button', { name: 'Resume connection' }).click();
  await until('connected', () => connected(page), [page]);
}

async function provision(page) {
  const locator = page.getByTestId('funding-address');
  await until('browser funding address', () => locator.isVisible(), [page]);
  const address = await locator.textContent();
  assert.match(address, /^ckt1[a-z0-9]+$/);
  const contribution = Math.max(
    1000,
    Math.ceil(Number(BigInt(config.funding.minimumFundingAmount)) / 1e8),
  );
  const { stdout } = await execute(
    process.env.OFFCKB_BINARY ?? 'offckb',
    ['--json', 'deposit', address, String(contribution + 500), '--network', 'devnet'],
    { timeout: 90_000 },
  );
  const deposit = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((row) => row.command === 'deposit');
  assert.match(deposit?.txHash ?? '', /^0x[0-9a-f]{64}$/);
  await until(
    'committed faucet deposit',
    async () => {
      const response = await fetch(new URL('/api/ckb', origin), {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'get_transaction',
          params: [deposit.txHash],
        }),
      });
      if (!response.ok) throw new Error(`CKB verification RPC returned HTTP ${response.status}`);
      const status = (await response.json()).result?.tx_status;
      if (status?.status === 'rejected') throw new Error('CKB rejected the faucet deposit');
      return status?.status === 'committed';
    },
    [page],
    90_000,
  );
  console.log(`Committed devnet funding for browser address (${deposit.txHash})`);
}

async function openAndWait(page) {
  await open(page);
  await dialog(page).getByRole('heading', { name: 'Open channel' }).waitFor();
  assert.match(await dialog(page).innerText(), /Maximum funding fee\s+1 CKB/);
  const resumeFunding = page.getByRole('button', { name: 'Resume funding', exact: true });
  await until(
    'live funded channel',
    async () => {
      if (await ready(page)) return true;
      const alert = page.getByRole('alert');
      if (
        (await alert.count()) &&
        (await alert.first().innerText()).includes('CapacityNotEnough')
      ) {
        throw new Error(
          `LSP could not build the funding transaction: ${await alert.first().innerText()}`,
        );
      }
      if ((await resumeFunding.isVisible()) && (await resumeFunding.isEnabled()))
        await resumeFunding.click();
      return false;
    },
    [page],
    150_000,
    true,
  );
}

try {
  const payer = await pageForWallet();
  for (const width of [320, 375, 414, 768]) {
    await payer.setViewportSize({ width, height: 830 });
    await payer.getByRole('heading', { name: 'Hosted wallet' }).waitFor();
    assert.equal(
      await payer.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
  }
  await payer.setViewportSize({ width: 1280, height: 880 });

  await unlock(payer, 'wrong-enrollment-code');
  await payer
    .getByText('Tenant registration endpoint returned HTTP 403: Invalid enrollment code')
    .waitFor();
  await unlock(payer, enrollment);
  await until('wallet registration', () => connected(payer), [payer]);
  const payerTenant = await payer.getByTestId('tenant').textContent();
  await payer.reload();
  await unlock(payer, '', 'wrong-wallet-password');
  await payer.getByRole('alert').waitFor();
  await unlock(payer, '');
  await until('wallet restoration', () => connected(payer), [payer]);
  assert.equal(await payer.getByTestId('tenant').textContent(), payerTenant);
  await payer.getByText('Wallet restored', { exact: true }).waitFor();
  for (const width of [320, 375, 414, 768]) {
    await payer.setViewportSize({ width, height: 830 });
    const lock = await payer.getByRole('button', { name: 'Lock wallet' }).boundingBox();
    assert.ok(lock && lock.x >= 0 && lock.x + lock.width <= width, 'Lock control is fully visible');
    assert.equal(
      await payer.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
  }
  await payer.setViewportSize({ width: 1280, height: 880 });
  assert.ok(wasmFetched, 'The bundled signer WASM must be fetched over HTTP');
  console.log(
    'Browser WASM, enrollment authorization, wrong password and IndexedDB tenant restore passed',
  );

  if (live) {
    await provision(payer);
    await until(
      'initial signing subscription',
      async () => count(payer, 'signingSubscriptionAccepted') > 0,
      [payer],
    );
    const initialSubscriptions = count(payer, 'signingSubscriptionAccepted');
    await payer.evaluate(() => {
      for (const socket of window.walletTestSockets) socket.close(4000, 'test reconnect');
    });
    await until(
      'WebSocket resubscription',
      async () =>
        count(payer, 'signingSubscriptionAccepted') > initialSubscriptions &&
        (await connected(payer)),
      [payer],
      60_000,
    );
    console.log('Closing the real browser WebSocket triggered signing resubscription');

    const originalOpens = count(payer, 'open_channel_with_external_funding');
    await open(payer);
    await dialog(payer).getByRole('heading', { name: 'Open channel' }).waitFor();
    await capture(payer, 'funding-confirmation');
    await dialog(payer).getByRole('button', { name: 'Decline', exact: true }).click();
    await until(
      'declined approval notice',
      () => payer.getByText('Signature declined.').isVisible(),
      [payer],
    );
    assert.equal(count(payer, 'open_channel_with_external_funding'), originalOpens);
    await resume(payer);

    await open(payer);
    await dialog(payer).getByRole('heading', { name: 'Open channel' }).waitFor();
    await payer.getByText('Signature approval expired.').waitFor();
    assert.equal(count(payer, 'open_channel_with_external_funding'), originalOpens);
    await resume(payer);

    await open(payer);
    await dialog(payer).getByRole('heading', { name: 'Open channel' }).waitFor();
    const address = await payer.getByTestId('funding-address').textContent();
    await payer.reload();
    await unlock(payer, '');
    await until('recovery after interrupted confirmation', () => connected(payer), [payer]);
    assert.equal(await payer.getByTestId('funding-address').textContent(), address);
    assert.equal(await dialog(payer).isVisible(), false);
    assert.equal(count(payer, 'open_channel_with_external_funding'), originalOpens);
    console.log('Decline, timeout and refresh before approval sent no live opening request');

    await openAndWait(payer);
    const payee = await pageForWallet();
    await unlock(payee, enrollment);
    await until('payee connected', () => connected(payee), [payee]);
    await provision(payee);
    await openAndWait(payee);
    assert.ok(
      count(payer, 'submit_channel_signature') > 0 && count(payee, 'submit_channel_signature') > 0,
    );
    assert.ok(
      count(payer, 'submit_signed_funding_tx') > 0 && count(payee, 'submit_signed_funding_tx') > 0,
    );
    console.log('Both browser wallets signed commitments and funded real channels');

    await payee.getByRole('button', { name: 'Create invoice' }).click();
    const invoice = await payee.getByLabel('Share invoice').inputValue();
    assert.ok(
      invoice.startsWith('fibd5000000001'),
      'Expected a devnet invoice for 500000000 shannons',
    );
    await payee.reload();
    await unlock(payee, '');
    await until('persisted incoming invoice', () => paymentRecords(payee).isVisible(), [payee]);
    await payer.getByLabel('Invoice', { exact: true }).fill(invoice);
    await payer.getByRole('button', { name: 'Pay invoice' }).click();
    await dialog(payer).getByRole('heading', { name: 'Pay invoice' }).waitFor();
    assert.match(await dialog(payer).innerText(), /Amount\s+5 CKB/);
    await capture(payer, 'payment-confirmation');
    const previousSends = count(payer, 'send_payment');
    await payer.evaluate(() => {
      window.walletTestHoldPaymentReply = true;
    });
    await dialog(payer).getByRole('button', { name: 'Approve signature', exact: true }).click();
    await payer.waitForFunction(() => window.walletTestHeldPayment !== undefined);
    const sentHash = await payer.evaluate(() => window.walletTestHeldPayment);
    assert.match(sentHash ?? '', /^0x[0-9a-f]{64}$/, 'fnn must accept the original send');
    await payer.reload();
    await unlock(payer, '');
    await until(
      'settled payment on both tenants',
      async () =>
        (await paymentRecords(payer)
          .getByText('Success · Complete', { exact: true })
          .isVisible()) &&
        (await paymentRecords(payee).getByText('Paid · Complete', { exact: true }).isVisible()),
      [payer, payee],
      150_000,
      true,
    );
    await paymentRecords(payer).getByText(sentHash, { exact: true }).waitFor();
    await paymentRecords(payee).getByText(sentHash, { exact: true }).waitFor();
    assert.equal(count(payer, 'send_payment'), previousSends + 1);
    console.log(
      `5 CKB payment resolved in both browsers after losing the fnn reply and reloading, with one send (${sentHash})`,
    );

    await payee.getByRole('button', { name: 'Create invoice' }).click();
    await paymentRecords(payee).getByText('Open', { exact: true }).waitFor();
    assert.equal(count(payee, 'newInvoiceWithFiveMinuteExpiry'), 2);
    assert.ok(await payee.getByRole('button', { name: 'Create invoice' }).isDisabled());
    assert.ok(await payee.getByRole('button', { name: 'Pay invoice' }).isDisabled());
    await until(
      'cooperative close available with an unpaid invoice',
      () => payee.getByRole('button', { name: 'Close channel' }).isEnabled(),
      [payee],
    );

    for (const page of [payer, payee]) {
      await page.getByRole('button', { name: 'Close channel' }).click();
      await dialog(page).getByRole('heading', { name: 'Close channel' }).waitFor();
      await until(
        'on-chain verified close',
        () => channelRecords(page).getByText('Closed', { exact: true }).isVisible(),
        [page],
        150_000,
        true,
      );
    }
    await payer.reload();
    await unlock(payer, '');
    await channelRecords(payer).getByText('Closed', { exact: true }).waitFor();
    await paymentRecords(payer).getByText('Success · Complete', { exact: true }).waitFor();
    await capture(payer, 'restored-wallet-history');
    await payer.setViewportSize({ width: 375, height: 830 });
    assert.equal(
      await payer.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await capture(payer, 'restored-wallet-mobile');
    console.log(
      'Both cooperative closes verified on chain, including with an unpaid receiver invoice; history survived reload',
    );
  }

  assert.deepEqual(browserErrors, []);
} finally {
  await browser.close();
}
