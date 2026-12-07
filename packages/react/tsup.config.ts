import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts', lsp: 'src/use-hosted-lsp.ts' },
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'es2022',
  outDir: 'dist',
  external: ['react', 'react/jsx-runtime', '@fiber-pay/lsp', '@nervosnetwork/fiber-js', 'qrcode.react'],
});
