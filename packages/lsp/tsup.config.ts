import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'ccc/index': 'src/ccc/index.ts',
    'node/index': 'src/node/index.ts',
    'server/index': 'src/server/index.ts',
    'testing/index': 'src/testing/index.ts',
  },
  format: ['esm'],
  dts: true,
  clean: true,
  splitting: true,
  sourcemap: true,
  target: 'es2022',
  outDir: 'dist',
  shims: true,
  external: [/^@ckb-ccc\/core(\/.*)?$/],
});
