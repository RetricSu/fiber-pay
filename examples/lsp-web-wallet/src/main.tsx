import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import type { WalletConfig } from './config.js';
import './wallet.css';

function Bootstrap() {
  const [config, setConfig] = useState<WalletConfig>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        if (!isSecureContext || !crypto.subtle || !navigator.locks || !indexedDB) {
          throw new Error(
            'Open this wallet over HTTPS or loopback in a browser with Web Crypto, IndexedDB and Web Locks.',
          );
        }
        const response = await fetch('/api/wallet/config', { signal: abort.signal });
        if (!response.ok) throw new Error('Wallet configuration is unavailable.');
        const options: WalletConfig = await response.json();
        if (new URL(options.lsp.rpcUrl).origin !== location.origin) {
          throw new Error('Open the exact origin configured by LSP_APP_ORIGIN.');
        }
        if (!abort.signal.aborted) setConfig(options);
      } catch (failure) {
        if (!abort.signal.aborted)
          setError(failure instanceof Error ? failure.message : 'Unable to start the wallet.');
      }
    })();
    return () => abort.abort();
  }, []);
  if (config) return <App config={config} />;
  return (
    <main className="shell">
      <h1>Fiber Wallet</h1>
      <p role={error ? 'alert' : 'status'}>{error ?? 'Loading wallet…'}</p>
    </main>
  );
}

const element = document.getElementById('root');
if (!element) throw new Error('Wallet root element is missing');
createRoot(element).render(
  <StrictMode>
    <Bootstrap />
  </StrictMode>,
);
