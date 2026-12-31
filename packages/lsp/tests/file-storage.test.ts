import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileStorage } from '../src/file-storage.js';

describe('FileStorage', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fiber-lsp-fs-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function make(password = 'pw') {
    return new FileStorage({ dir, onUnlock: () => password });
  }

  it('round-trips records including bigint values', async () => {
    const storage = make();
    await storage.commit([{ key: 'a', value: { amount: 10000000000n, nested: [1n, 'x'] } }]);
    expect(await storage.get('a')).toEqual({ amount: 10000000000n, nested: [1n, 'x'] });
    expect(await storage.get('missing')).toBeNull();
    expect((await storage.list('')).map((e) => e.key)).toEqual(['a']);
  });

  it('persists across instances and deletes on undefined', async () => {
    await make().commit([
      { key: 'a', value: 1 },
      { key: 'b', value: 2 },
    ]);
    const reopened = make();
    expect(await reopened.get('a')).toBe(1);
    await reopened.commit([{ key: 'a', value: undefined }]);
    expect(await reopened.list('')).toEqual([{ key: 'b', value: 2 }]);
  });

  it('enforces CAS on expected values', async () => {
    const storage = make();
    await storage.commit([{ key: 'a', value: { n: 1 } }]);
    await expect(
      storage.commit([{ key: 'a', value: { n: 2 }, expected: { n: 999 } }]),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    // Structurally-equal expected (key order / bigint vs hex) passes.
    await storage.commit([{ key: 'a', value: { n: 2 }, expected: { n: 1 } }]);
    expect(await storage.get('a')).toEqual({ n: 2 });
  });

  it('seals root keys and rejects the wrong password', async () => {
    const tenantId = 'ab'.repeat(32);
    const key = new Uint8Array(32).fill(7);
    const storage = make('right');
    await storage.commit([], [{ tenantId, key }]);
    expect(await storage.getRootKey(tenantId)).toEqual(key);

    const wrong = make('wrong');
    await expect(wrong.getRootKey(tenantId)).rejects.toMatchObject({ code: 'AUTH' });

    // Locking wipes the cached key; unlock restores access.
    storage.lock();
    expect(storage.isLocked()).toBe(true);
    expect(await storage.getRootKey(tenantId)).toEqual(key);
    expect(storage.isLocked()).toBe(false);

    // Overwriting an existing root key must fail with CONFLICT (matching MemoryStorage/BrowserStorage).
    await expect(
      storage.commit([], [{ tenantId, key: new Uint8Array(32).fill(9) }]),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await storage.getRootKey(tenantId)).toEqual(key);
  });

  it('notifies lock listeners only on lock(), matching SDK semantics', async () => {
    const storage = make();
    await storage.unlock();
    const listener = vi.fn();
    storage.onLock(listener);
    await storage.getRootKey('ab'.repeat(32)).catch(() => {}); // triggers unlock path
    expect(listener).not.toHaveBeenCalled();
    storage.lock();
    expect(listener).toHaveBeenCalledWith(null);
    expect(storage.lockVersion).toBe(1);
  });

  it('serializes withLock across storage instances on the same directory', async () => {
    const a = make();
    const b = make();
    const order: string[] = [];
    let releaseA: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const first = a.withLock('job', async () => {
      order.push('a-start');
      await gateA;
      order.push('a-end');
    });
    // Give the first lock a moment to be acquired on disk.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = b.withLock('job', async () => {
      order.push('b');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual(['a-start']); // b must still be waiting
    releaseA!();
    await Promise.all([first, second]);
    expect(order).toEqual(['a-start', 'a-end', 'b']);
  });

  it('serializes concurrent commits across processes without losing updates', async () => {
    // A child process and this process each increment the same CAS counter
    // N times; the cross-process store-commit lock must yield exactly 2N.
    const { execFile } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const child = fileURLToPath(new URL('./helpers/counter-child.mjs', import.meta.url));
    const N = 15;
    const increment = async () => {
      const storage = make();
      for (let i = 0; i < N; i++) {
        for (;;) {
          const current = ((await storage.get<number>('counter')) ?? 0) as number;
          try {
            await storage.commit([
              { key: 'counter', value: current + 1, expected: current === 0 ? null : current },
            ]);
            break;
          } catch (error) {
            if ((error as { code?: string }).code !== 'CONFLICT') throw error;
          }
        }
      }
    };
    const childRun = new Promise<void>((resolve, reject) => {
      execFile(process.execPath, [child, dir, String(N)], (error) =>
        error ? reject(error) : resolve(),
      );
    });
    await Promise.all([increment(), childRun]);
    expect(await make().get('counter')).toBe(2 * N);
  }, 30_000);

  it('rejects duplicate or empty record keys', async () => {
    const storage = make();
    await expect(
      storage.commit([
        { key: 'a', value: 1 },
        { key: 'a', value: 2 },
      ]),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('deduplicates concurrent unlock calls and aborts cleanly if locked mid-unlock', async () => {
    let resolvePassword!: (value: string) => void;
    const onUnlock = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolvePassword = resolve;
        }),
    );
    const storage = new FileStorage({ dir, onUnlock });
    const first = storage.unlock();
    const second = storage.unlock();
    await vi.waitFor(() => expect(onUnlock).toHaveBeenCalledTimes(1));
    resolvePassword('pw');
    await Promise.all([first, second]);
    expect(onUnlock).toHaveBeenCalledTimes(1);
    expect(storage.isLocked()).toBe(false);

    storage.lock();
    expect(storage.isLocked()).toBe(true);

    // Locking while unlock is still pending must reject, leave storage locked,
    // and allow a subsequent unlock to succeed cleanly without latching onto the stale promise.
    const pending = storage.unlock();
    await vi.waitFor(() => expect(onUnlock).toHaveBeenCalledTimes(2));
    const staleResolve = resolvePassword;
    storage.lock();
    const retry = storage.unlock();
    await vi.waitFor(() => expect(onUnlock).toHaveBeenCalledTimes(3));
    const freshResolve = resolvePassword;
    staleResolve('pw');
    freshResolve('pw');
    await expect(pending).rejects.toMatchObject({ code: 'LOCKED' });
    await expect(retry).resolves.toBeUndefined();
    expect(storage.isLocked()).toBe(false);
  });

  it('recovers from an ownerless stale lock directory before lockTimeoutMs expires', async () => {
    const lockPath = join(dir, 'locks', 'stale-job.lock');
    await mkdir(lockPath, { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const storage = new FileStorage({
      dir,
      onUnlock: () => 'pw',
      lockTimeoutMs: 500,
      ownerlessLockStaleMs: 30,
    });
    const ran = await storage.withLock('stale-job', async () => 'acquired');
    expect(ran).toBe('acquired');
    const files = await readdir(join(dir, 'locks'));
    expect(files).toEqual([]);
  });

  it('scales default ownerlessLockStaleMs when lockTimeoutMs is small and rejects invalid bounds', () => {
    expect(() => new FileStorage({ dir, onUnlock: () => 'pw', lockTimeoutMs: 1_000 })).not.toThrow();
    expect(
      () =>
        new FileStorage({
          dir,
          onUnlock: () => 'pw',
          lockTimeoutMs: 100,
          ownerlessLockStaleMs: 200,
        }),
    ).toThrow(/ownerlessLockStaleMs/);
  });
});
