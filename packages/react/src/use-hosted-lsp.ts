import {
  BrowserStorage,
  type ConfirmationRequest,
  type ConfirmationSummary,
  type ConnectionInfo,
  type CreateFiberLspOptions,
  connectTenant,
  createFiberLsp,
  describeConfirmation,
  type FiberLspConfig,
  FiberLspError,
  type FiberLspErrorCode,
  FiberLspEvent,
  type fiberlsp,
  type TenantRegistration,
  type TenantSession,
} from '@fiber-pay/lsp';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface UseHostedLspOptions extends Omit<CreateFiberLspOptions, 'storage' | 'onConfirm'> {
  storageName: string;
  fiberLsp: FiberLspConfig;
  /** Optional stored tenant ID to restore when multiple tenants share an LSP binding. */
  tenantId?: string;
  /** Optional asset hint forwarded to `describeConfirmation` for commitment signing reviews. */
  commitmentAsset?: 'ckb';
  confirmationTimeoutMs?: number;
}

export interface HostedLspConfirmation {
  request: ConfirmationRequest;
  /** Precomputed human-readable summary from `describeConfirmation(request, ...)`. */
  summary: ConfirmationSummary;
  expiresAt: number;
  /** A stale approval, including one clicked after the deadline, has no effect. */
  approve: () => void;
  reject: () => void;
}

export type ConfirmationOutcome = 'approved' | 'rejected' | 'expired' | 'interrupted';

export type HostedLspStatus = 'locked' | 'unlocking' | 'unlocked';

export interface UseHostedLspResult {
  wallet: (TenantSession & { storage: BrowserStorage }) | null;
  status: HostedLspStatus;
  connection: ConnectionInfo['state'] | null;
  confirmation: HostedLspConfirmation | null;
  confirmationOutcome: ConfirmationOutcome | null;
  error: string | null;
  /** Structured `FiberLspError.code` for the latest error (e.g. `'AUTH'`, `'LOCKED'`, `'NETWORK'`), if available. */
  errorCode: FiberLspErrorCode | null;
  unlock: (password: string, registration: TenantRegistration) => Promise<boolean>;
  lock: () => void;
  resume: () => void;
  refreshCredential: (registration: TenantRegistration) => Promise<boolean>;
}

// BrowserStorage.close() calls lock(), which broadcasts by default. A local
// unmount or a failed password must never lock another tab.
class WalletStorage extends BrowserStorage {
  private closing = false;

  override lock(broadcast = true) {
    super.lock(broadcast && !this.closing);
  }

  override async close() {
    this.closing = true;
    await super.close();
  }
}

interface WalletRuntime {
  storage: BrowserStorage;
  lsp?: fiberlsp;
  fiberLsp: FiberLspConfig;
  session?: TenantSession;
  startup?: Promise<void>;
  refreshing?: Promise<boolean>;
  unlisten?: () => void;
  interrupt?: () => void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): FiberLspErrorCode | null =>
  error instanceof FiberLspError ? error.code : null;

/** A single browser wallet session. Pass registration credentials only when unlocking or refreshing. */
export function useHostedLsp(options: UseHostedLspOptions): UseHostedLspResult {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const runtimeRef = useRef<WalletRuntime | undefined>(undefined);
  const cleanupRef = useRef<Promise<void> | undefined>(undefined);
  const [wallet, setWallet] = useState<(TenantSession & { storage: BrowserStorage }) | null>(null);
  const [status, setStatus] = useState<HostedLspStatus>('locked');
  const [connection, setConnection] = useState<ConnectionInfo['state'] | null>(null);
  const [confirmation, setConfirmation] = useState<HostedLspConfirmation | null>(null);
  const [confirmationOutcome, setConfirmationOutcome] = useState<ConfirmationOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<FiberLspErrorCode | null>(null);

  const dispose = useCallback((updateUi: boolean, broadcast = true) => {
    const runtime = runtimeRef.current;
    if (runtime) {
      runtime.unlisten?.();
      if (updateUi && runtime.interrupt) setConfirmationOutcome('interrupted');
      runtimeRef.current = undefined;
      runtime.interrupt?.();
      runtime.storage.lock(broadcast);
      const cleanup = (async () => {
        await runtime.startup;
        await runtime.refreshing?.catch(() => {});
        try {
          await runtime.session?.client.cleanup();
        } finally {
          await runtime.storage.close();
        }
      })().catch(() => {});
      cleanupRef.current = cleanup;
      void cleanup.then(() => {
        if (cleanupRef.current === cleanup) cleanupRef.current = undefined;
      });
    }
    if (updateUi) {
      setWallet(null);
      setStatus('locked');
      setConnection(null);
      setConfirmation(null);
    }
  }, []);

  useEffect(() => {
    const onPageHide = () => dispose(true, false);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      dispose(false, false);
    };
  }, [dispose]);

  const unlock = useCallback(
    async (password: string, registration: TenantRegistration): Promise<boolean> => {
      if (runtimeRef.current) return false;
      const {
        storageName,
        fiberLsp,
        tenantId,
        confirmationTimeoutMs = 60_000,
        ...clientOptions
      } = optionsRef.current;
      if (
        !Number.isSafeInteger(confirmationTimeoutMs) ||
        confirmationTimeoutMs <= 0 ||
        confirmationTimeoutMs > 2_147_483_647
      ) {
        setError('Confirmation timeout is outside the browser timer range');
        setErrorCode('INVALID_ARGUMENT');
        return false;
      }
      let passwordForUnlock: string | undefined = password;
      const storage = new WalletStorage({
        name: storageName,
        onUnlock: () => {
          if (passwordForUnlock === undefined)
            throw new FiberLspError('LOCKED', 'Unlock the wallet to continue');
          return passwordForUnlock;
        },
      });
      const runtime: WalletRuntime = { storage, fiberLsp };
      runtimeRef.current = runtime;
      const active = () => runtimeRef.current === runtime;
      runtime.unlisten = storage.onLock(() => {
        if (active()) dispose(true, false);
      });
      setStatus('unlocking');
      setError(null);
      setErrorCode(null);
      setConfirmationOutcome(null);
      setConnection('connecting');

      const startup = async () => {
        await cleanupRef.current;
        if (!active()) return;
        const confirm = (request: ConfirmationRequest): Promise<boolean> => {
          if (!active() || runtime.interrupt) return Promise.resolve(false);
          return new Promise((resolve) => {
            const expiresAt = Date.now() + confirmationTimeoutMs;
            const currentCommitmentAsset = optionsRef.current.commitmentAsset;
            const summary = describeConfirmation(request, {
              lspPublicKey: fiberLsp.nodePublicKey,
              ...(currentCommitmentAsset ? { commitmentAsset: currentCommitmentAsset } : {}),
            });
            const finish = (outcome: ConfirmationOutcome) => {
              if (runtime.interrupt !== interrupt) return;
              runtime.interrupt = undefined;
              clearTimeout(timer);
              if (active()) {
                setConfirmation(null);
                setConfirmationOutcome(outcome);
                if (outcome !== 'approved') setConnection('paused');
              }
              resolve(outcome === 'approved' && active());
            };
            const interrupt = () => finish('interrupted');
            const timer = setTimeout(() => finish('expired'), confirmationTimeoutMs);
            runtime.interrupt = interrupt;
            setConfirmationOutcome(null);
            setConfirmation({
              request,
              summary,
              expiresAt,
              approve: () => finish(Date.now() < expiresAt ? 'approved' : 'expired'),
              reject: () => finish('rejected'),
            });
          });
        };
        try {
          await storage.unlock();
          passwordForUnlock = undefined;
          if (!active()) return;
          const lsp = createFiberLsp({ ...clientOptions, storage, onConfirm: confirm });
          runtime.lsp = lsp;
          const session = await storage.withLock('hosted-lsp/bootstrap', () => {
            if (!active()) throw new FiberLspError('LOCKED', 'Wallet locked during startup');
            return connectTenant(lsp, {
              fiberLsp,
              registration,
              ...(tenantId ? { tenantId } : {}),
            });
          });
          runtime.session = session;
          if (!active()) return;
          session.client.on(FiberLspEvent.ConnectionChanged, ({ state }) => {
            if (active()) {
              // The SDK can recover over HTTP while the socket is in backoff. Its next
              // background WebSocket attempt emits connecting without a new recovery event.
              setConnection((previous) =>
                state === 'connecting' && previous === 'connected' ? previous : state,
              );
              if (state === 'connected') {
                setError(null);
                setErrorCode(null);
              }
            }
          });
          session.client.on(FiberLspEvent.Error, (failure) => {
            if (!active()) return;
            if (failure instanceof FiberLspError && failure.code === 'REJECTED') return;
            setError(message(failure));
            setErrorCode(codeOf(failure));
          });
          setWallet({ ...session, storage });
          setStatus('unlocked');
        } catch (failure) {
          if (active()) {
            setError(message(failure));
            setErrorCode(codeOf(failure));
            dispose(true, false);
          }
        } finally {
          passwordForUnlock = undefined;
        }
      };
      runtime.startup = startup();
      await runtime.startup;
      return active() && !!runtime.session;
    },
    [dispose],
  );

  const lock = useCallback(() => {
    dispose(true);
  }, [dispose]);

  const resume = useCallback(() => {
    const runtime = runtimeRef.current;
    if (runtime?.session && !runtime.interrupt) {
      setConfirmationOutcome(null);
      setError(null);
      setErrorCode(null);
      setConnection('connecting');
      runtime.session.client.credentialsChanged();
    }
  }, []);

  /**
   * Refresh the active tenant's LSP access credential in place without locking
   * or re-entering the wallet password. Useful when a long-lived session's
   * token expires or is revoked.
   *
   * Callers should ensure `registration.register` enforces a request timeout
   * (as `createHttpTenantRegistration` does by default), because locking waits
   * for an in-flight refresh before closing storage.
   */
  const refreshCredential = useCallback(
    async (registration: TenantRegistration): Promise<boolean> => {
      const runtime = runtimeRef.current;
      if (!runtime?.session || !runtime.lsp || runtime.interrupt || runtime.refreshing) {
        return false;
      }
      const active = () => runtimeRef.current === runtime;
      const { lsp, session, storage, fiberLsp } = runtime;

      const task = (async () => {
        try {
          setError(null);
          setErrorCode(null);
          setConnection((previous) => (previous === 'connected' ? previous : 'connecting'));
          const tenant = await storage.withLock('hosted-lsp/refresh', () => {
            if (!active()) throw new FiberLspError('LOCKED', 'Wallet locked during refresh');
            // `lsp.setup({ ..., refresh: true })` invokes `finishRegistration`,
            // which already triggers `client.credentialsChanged()` on the cached client.
            return lsp.setup({
              tenantId: session.tenant.tenantId,
              fiberLsp,
              registration,
              refresh: true,
            });
          });
          if (!active()) return false;
          const updatedSession: TenantSession = { ...session, tenant };
          runtime.session = updatedSession;
          setWallet({ ...updatedSession, storage });
          if (!runtime.interrupt) {
            setError(null);
            setErrorCode(null);
            setConfirmationOutcome(null);
          }
          return true;
        } catch (failure) {
          if (active()) {
            setError(message(failure));
            setErrorCode(codeOf(failure));
          }
          return false;
        }
      })();

      runtime.refreshing = task;
      void task.finally(() => {
        if (runtime.refreshing === task) {
          runtime.refreshing = undefined;
        }
      });
      return task;
    },
    [],
  );

  return {
    wallet,
    status,
    connection,
    confirmation,
    confirmationOutcome,
    error,
    errorCode,
    unlock,
    lock,
    resume,
    refreshCredential,
  };
}
