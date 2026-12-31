import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { mkdir, open as openFile, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  LockListener,
  RootKeyWrite,
  Storage,
  StorageChange,
  StorageEntry,
} from 'fiber-lsp-sdk';
import { FiberLspError } from 'fiber-lsp-sdk';

const scryptAsync = promisify(scrypt);
const CANARY_PLAINTEXT = 'fiber-pay-lsp-file-storage-v1';
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_OWNERLESS_LOCK_STALE_MS = 5_000;

interface Sealed {
  iv: string;
  ct: string;
}

interface StoreFile {
  version: 1;
  kdf: { salt: string; canary: Sealed };
  records: Record<string, unknown>;
  roots: Record<string, Sealed>;
}

export interface FileStorageOptions {
  /** Directory holding the store file and lock files. Created on demand. */
  dir: string;
  /**
   * Asked for the password when root keys must be decrypted ('unlock') or when
   * the store is first created ('create'). An empty password is allowed but
   * provides obfuscation only — use a real secret for anything beyond devnet.
   */
  onUnlock: (request: { reason: 'create' | 'unlock' }) => string | Promise<string>;
  /** Maximum time to wait for a file lock before timing out. Default 30_000 ms. */
  lockTimeoutMs?: number;
  /**
   * Age after which a lock directory without a valid owner record is treated as
   * crashed/stale. Must be shorter than `lockTimeoutMs`. Default 5_000 ms.
   */
  ownerlessLockStaleMs?: number;
}

/** Structural comparison matching the SDK's CAS semantics, including BigInt. */
function canonical(value: unknown): string | undefined {
  if (typeof value === 'bigint') return JSON.stringify(`0x${value.toString(16)}`);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(',')}}`;
}

function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    typeof v === 'bigint' ? { $fiberLspBigint: `0x${v.toString(16)}` } : v,
  );
}

function deserialize<T>(text: string): T {
  return JSON.parse(text, (_key, v) =>
    v && typeof v === 'object' && typeof v.$fiberLspBigint === 'string'
      ? BigInt(v.$fiberLspBigint)
      : v,
  ) as T;
}

function seal(dataKey: Buffer, plaintext: Buffer): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dataKey, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString('hex'), ct: ct.toString('hex') };
}

function open(dataKey: Buffer, sealed: Sealed): Buffer {
  const raw = Buffer.from(sealed.ct, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', dataKey, Buffer.from(sealed.iv, 'hex'));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
}

/**
 * Persistent `Storage` for Node.js apps, backed by a single JSON store file.
 *
 * - Records are stored as plaintext JSON (protocol state, not secrets) with
 *   BigInt round-tripping; root keys are AES-256-GCM sealed with a
 *   scrypt-derived key from the unlock password.
 * - `commit` is atomic (write-temp + fsync + rename) and applies CAS
 *   (`expected`) checks against the on-disk state re-read per commit.
 * - `withLock` is exclusive across processes on the same host via atomic
 *   lock directories with PID-based stale detection.
 *
 * Mirrors the semantics of the SDK's MemoryStorage/BrowserStorage so tenants
 * registered through this storage survive process restarts.
 */
export class FileStorage implements Storage {
  private readonly dir: string;
  private readonly file: string;
  private readonly locksDir: string;
  private readonly onUnlock: FileStorageOptions['onUnlock'];
  private readonly lockTimeoutMs: number;
  private readonly ownerlessLockStaleMs: number;
  private dataKey: Buffer | undefined;
  private unlocking: Promise<Buffer> | undefined;
  private listeners = new Set<LockListener>();
  private commitQueue: Promise<unknown> = Promise.resolve();
  private lockQueues = new Map<string, Promise<unknown>>();
  lockVersion = 0;

  constructor(options: FileStorageOptions) {
    const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    if (!Number.isFinite(lockTimeoutMs) || lockTimeoutMs <= 0) {
      throw new FiberLspError('INVALID_ARGUMENT', 'lockTimeoutMs must be a positive finite number');
    }
    const ownerlessLockStaleMs =
      options.ownerlessLockStaleMs ?? Math.min(DEFAULT_OWNERLESS_LOCK_STALE_MS, lockTimeoutMs / 2);
    if (
      !Number.isFinite(ownerlessLockStaleMs) ||
      ownerlessLockStaleMs <= 0 ||
      ownerlessLockStaleMs >= lockTimeoutMs
    ) {
      throw new FiberLspError(
        'INVALID_ARGUMENT',
        'ownerlessLockStaleMs must be positive and strictly less than lockTimeoutMs',
      );
    }
    this.dir = options.dir;
    this.file = join(options.dir, 'store.json');
    this.locksDir = join(options.dir, 'locks');
    this.onUnlock = options.onUnlock;
    this.lockTimeoutMs = lockTimeoutMs;
    this.ownerlessLockStaleMs = ownerlessLockStaleMs;
  }

  private async readStore(): Promise<StoreFile | null> {
    try {
      return deserialize<StoreFile>(await readFile(this.file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new FiberLspError('STORAGE', `Cannot read store file: ${(error as Error).message}`);
    }
  }

  private async writeStore(store: StoreFile): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    let renamed = false;
    try {
      const handle = await openFile(tmp, 'w', 0o600);
      try {
        await handle.writeFile(serialize(store));
        await handle.sync(); // fsync: a power loss must not lose the last commit
      } finally {
        await handle.close();
      }
      await rename(tmp, this.file);
      renamed = true;
    } finally {
      if (!renamed) {
        await rm(tmp, { force: true }).catch(() => {});
      }
    }
    // Best-effort directory fsync so the rename itself is durable.
    try {
      const dirHandle = await openFile(this.dir, 'r');
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch {
      // Some platforms/filesystems do not allow fsync on directories.
    }
  }

  private async ensureUnlocked(): Promise<Buffer> {
    if (this.dataKey) return this.dataKey;
    if (this.unlocking) return this.unlocking;

    const startLockVersion = this.lockVersion;
    const attempt = (async () => {
      const existing = await this.readStore();
      const password = await this.onUnlock({ reason: existing ? 'unlock' : 'create' });
      const salt = existing ? Buffer.from(existing.kdf.salt, 'hex') : randomBytes(32);
      const key = (await scryptAsync(password, salt, 32)) as Buffer;
      try {
        if (existing) {
          try {
            if (open(key, existing.kdf.canary).toString('utf8') !== CANARY_PLAINTEXT) {
              throw new Error('canary mismatch');
            }
          } catch {
            throw new FiberLspError('AUTH', 'Incorrect storage password');
          }
        } else {
          if (this.lockVersion !== startLockVersion) {
            throw new FiberLspError('LOCKED', 'Storage locked during unlock');
          }
          await this.writeStore({
            version: 1,
            kdf: { salt: salt.toString('hex'), canary: seal(key, Buffer.from(CANARY_PLAINTEXT)) },
            records: {},
            roots: {},
          });
        }
        if (this.lockVersion !== startLockVersion) {
          throw new FiberLspError('LOCKED', 'Storage locked during unlock');
        }
        this.dataKey = key;
        return key;
      } catch (error) {
        key.fill(0);
        throw error;
      }
    })();

    this.unlocking = attempt;
    try {
      return await attempt;
    } finally {
      if (this.unlocking === attempt) {
        this.unlocking = undefined;
      }
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener(null);
  }

  /** Wipe the in-memory data key; root keys require unlock again. */
  lock(): void {
    const hadKey = this.dataKey !== undefined;
    const hadUnlock = this.unlocking !== undefined;
    this.unlocking = undefined;
    if (this.dataKey) {
      this.dataKey.fill(0);
      this.dataKey = undefined;
    }
    if (hadKey || hadUnlock) {
      this.lockVersion++;
      this.notify();
    }
  }

  async unlock(): Promise<void> {
    await this.ensureUnlocked();
  }

  isLocked(): boolean {
    return this.dataKey === undefined;
  }

  onLock(listener: LockListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async get<T>(key: string): Promise<T | null> {
    const store = await this.readStore();
    const value = store?.records[key];
    // structuredClone so callers can never mutate stored state in place.
    return value === undefined ? null : structuredClone(value as T);
  }

  async list<T>(prefix: string): Promise<StorageEntry<T>[]> {
    const store = await this.readStore();
    if (!store) return [];
    return Object.entries(store.records)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value: structuredClone(value as T) }));
  }

  async commit(
    changes: readonly StorageChange[],
    roots: readonly RootKeyWrite[] = [],
  ): Promise<void> {
    if (new Set(changes.map((c) => c.key)).size !== changes.length || changes.some((c) => !c.key)) {
      throw new FiberLspError('INVALID_ARGUMENT', 'Duplicate or empty record key');
    }
    if (roots.some((r) => !/^[0-9a-f]{64}$/.test(r.tenantId) || r.key.length !== 32)) {
      throw new FiberLspError('INVALID_ARGUMENT', 'Invalid root key');
    }
    const run = this.commitQueue.then(() =>
      // The lock directory serializes the read-modify-write across processes;
      // without it two writers could silently lose each other's commits.
      this.withFileLock('store-commit', async () => {
        let store = await this.readStore();
        if (!store) {
          // First write: create the store (prompts the 'create' unlock).
          await this.ensureUnlocked();
          store = await this.readStore();
        }
        if (!store) {
          throw new FiberLspError('STORAGE', 'Store file could not be created');
        }
        for (const change of changes) {
          if (change.expected !== undefined) {
            const current = canonical(store.records[change.key] ?? null);
            if (current !== canonical(change.expected)) {
              throw new FiberLspError('CONFLICT', `Record changed concurrently: ${change.key}`);
            }
          }
        }
        for (const change of changes) {
          if (change.value === undefined) delete store.records[change.key];
          else store.records[change.key] = deserialize(serialize(change.value));
        }
        for (const root of roots) {
          if (store.roots[root.tenantId]) {
            throw new FiberLspError('CONFLICT', `Root key already exists for ${root.tenantId}`);
          }
        }
        for (const root of roots) {
          const dataKey = await this.ensureUnlocked();
          store.roots[root.tenantId] = seal(dataKey, Buffer.from(root.key));
        }
        await this.writeStore(store);
      }),
    );
    this.commitQueue = run.catch(() => {});
    return run;
  }

  async getRootKey(tenantId: string): Promise<Uint8Array> {
    const dataKey = await this.ensureUnlocked();
    const store = await this.readStore();
    const sealed = store?.roots[tenantId];
    if (!sealed) {
      throw new FiberLspError('NOT_FOUND', `No root key for tenant ${tenantId}`);
    }
    return new Uint8Array(open(dataKey, sealed));
  }

  async withLock<T>(name: string, action: () => Promise<T>): Promise<T> {
    // Serialize within this process first, then across processes via an
    // atomic lock directory (mkdir fails with EEXIST while held).
    const previous = this.lockQueues.get(name) ?? Promise.resolve();
    const run = previous.then(() => this.withFileLock(name, action));
    this.lockQueues.set(
      name,
      run.catch(() => {}),
    );
    return run;
  }

  private async withFileLock<T>(name: string, action: () => Promise<T>): Promise<T> {
    await mkdir(this.locksDir, { recursive: true });
    const lockPath = join(this.locksDir, `${encodeURIComponent(name)}.lock`);
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired = false;
    while (!acquired) {
      try {
        await mkdir(lockPath);
        acquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const lockState = await this.inspectLock(lockPath);
        if (lockState === 'vanished') {
          // Already released by the previous holder — retry mkdir directly without
          // calling rm(), which could otherwise delete a fresh lock acquired in between.
          continue;
        }
        if (lockState === 'stale') {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
        if (Date.now() > deadline) {
          throw new FiberLspError('STORAGE', `Timed out waiting for lock ${name}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try {
      await writeFile(
        join(lockPath, 'owner.json'),
        serialize({ pid: process.pid, at: Date.now() }),
        { mode: 0o600 },
      );
      return await action();
    } finally {
      await rm(lockPath, { recursive: true, force: true });
    }
  }

  private async inspectLock(lockPath: string): Promise<'held' | 'stale' | 'vanished'> {
    try {
      const owner = deserialize<{ pid?: number }>(
        await readFile(join(lockPath, 'owner.json'), 'utf8'),
      );
      if (Number.isInteger(owner.pid) && (owner.pid as number) > 0) {
        try {
          process.kill(owner.pid as number, 0);
          return 'held'; // owner alive
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'stale' : 'held';
        }
      }
      // Malformed owner record without a PID: fall back to age-based staleness.
      const info = await stat(lockPath);
      return Date.now() - info.mtimeMs > this.ownerlessLockStaleMs ? 'stale' : 'held';
    } catch {
      // No owner file yet (or crashed between mkdir and writing owner.json):
      // treat as stale once older than ownerlessLockStaleMs (< lockTimeoutMs).
      try {
        const info = await stat(lockPath);
        return Date.now() - info.mtimeMs > this.ownerlessLockStaleMs ? 'stale' : 'held';
      } catch {
        return 'vanished';
      }
    }
  }
}
