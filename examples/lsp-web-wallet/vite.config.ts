import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { createWalletBackend } from './server.js';

function walletBackend(mock: boolean): Plugin {
  return {
    name: 'wallet-backend',
    async configureServer(server) {
      const backend = await createWalletBackend(mock);
      server.middlewares.use(backend.middleware);
      server.httpServer?.once('close', () => {
        void backend.close();
      });
    },
    async configurePreviewServer(server) {
      const backend = await createWalletBackend(mock);
      server.middlewares.use(backend.middleware);
      server.httpServer.once('close', () => {
        void backend.close();
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), walletBackend(mode === 'mock')],
  server: {
    host: '127.0.0.1',
    port: 5178,
    strictPort: true,
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.devnet/**', '**/operator-token*'],
    },
  },
  preview: { host: '127.0.0.1', port: 5178, strictPort: true },
  // The upstream signer uses top-level await and fetches WASM relative to import.meta.url.
  optimizeDeps: { exclude: ['@fiber-pay/lsp', '@fiber-pay/react/lsp', 'fiber-lsp-sdk'] },
  build: { target: 'es2022' },
}));
