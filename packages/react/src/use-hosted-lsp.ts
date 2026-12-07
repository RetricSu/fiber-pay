import {
  BrowserStorage,
  type ConfirmationRequest,
  type ConnectionInfo,
  type CreateFiberLspOptions,
  connectTenant,
  createFiberLsp,
  type FiberLspConfig,
  FiberLspError,
  FiberLspEvent,
  type TenantRegistration,
  type TenantSession,
} from '@fiber-pay/lsp';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface UseHostedLspOptions extends Omit<CreateFiberLspOptions, 'storage' | 'onConfirm'> {
  storageName: string;
  fiberLsp: FiberLspConfig;
  confirmationTimeoutMs?: number;
}

export interface HostedLspConfirmation {
  request: ConfirmationRequest;
  expiresAt: number;
  /** A stale approval, including one clicked after the deadline, has no effect. */
  approve: () => void;
  reject: () => void;
}

type ConfirmationOutcome = 'approved' | 'rejected' | 'expired' | 'interrupted';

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
  session?: TenantSession;
  startup?: Promise<void>;
  unlisten?: () => void;
  interrupt?: () => void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A single browser wallet session. Pass registration credentials only when unlocking. */
export function useHostedLsp(options: UseHostedLspOptions) {
  const runtimeRef = useRef<WalletRuntime | undefined>(undefined);
  const cleanupRef = useRef<Promise<void> | undefined>(undefined);
  const [wallet, setWallet] = useState<(TenantSession & { storage: BrowserStorage }) | null>(null);
  const [status, setStatus] = useState<'locked' | 'unlocking' | 'unlocked'>('locked');
  const [connection, setConnection] = useState<ConnectionInfo['state'] | null>(null);
  const [confirmation, setConfirmation] = useState<HostedLspConfirmation | null>(null);
  const [confirmationOutcome, setConfirmationOutcome] = useState<ConfirmationOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  const unlock = async (password: string, registration: TenantRegistration): Promise<boolean> => {
    if (runtimeRef.current) return false;
    const { storageName, fiberLsp, confirmationTimeoutMs = 60_000, ...clientOptions } = options;
    if (
      !Number.isSafeInteger(confirmationTimeoutMs) ||
      confirmationTimeoutMs <= 0 ||
      confirmationTimeoutMs > 2_147_483_647
    ) {
      setError('Confirmation timeout is outside the browser timer range');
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
    const runtime: WalletRuntime = { storage };
    runtimeRef.current = runtime;
    const active = () => runtimeRef.current === runtime;
    runtime.unlisten = storage.onLock(() => {
      if (active()) dispose(true, false);
    });
    setStatus('unlocking');
    setError(null);
    setConfirmationOutcome(null);
    setConnection('connecting');

    const startup = async () => {
      await cleanupRef.current;
      if (!active()) return;
      const confirm = (request: ConfirmationRequest): Promise<boolean> => {
        if (!active() || runtime.interrupt) return Promise.resolve(false);
        return new Promise((resolve) => {
          const expiresAt = Date.now() + confirmationTimeoutMs;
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
        const session = await storage.withLock('hosted-lsp/bootstrap', () => {
          if (!active()) throw new FiberLspError('LOCKED', 'Wallet locked during startup');
          return connectTenant(lsp, { fiberLsp, registration });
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
            if (state === 'connected') setError(null);
          }
        });
        session.client.on(FiberLspEvent.Error, (failure) => {
          if (!active()) return;
          if (failure instanceof FiberLspError && failure.code === 'REJECTED') return;
          setError(message(failure));
        });
        setWallet({ ...session, storage });
        setStatus('unlocked');
      } catch (failure) {
        if (active()) {
          setError(message(failure));
          dispose(true, false);
        }
      } finally {
        passwordForUnlock = undefined;
      }
    };
    runtime.startup = startup();
    await runtime.startup;
    return active() && !!runtime.session;
  };

  const resume = () => {
    const runtime = runtimeRef.current;
    if (runtime?.session && !runtime.interrupt) {
      setConfirmationOutcome(null);
      setError(null);
      setConnection('connecting');
      runtime.session.client.credentialsChanged();
    }
  };

  return {
    wallet,
    status,
    connection,
    confirmation,
    confirmationOutcome,
    error,
    unlock,
    lock: () => dispose(true),
    resume,
  };
}
