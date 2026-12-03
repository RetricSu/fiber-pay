#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(__dirname, '..');

function fail(message) {
  console.error(`[check-react-version] ${message}`);
  process.exit(1);
}

function ok(message) {
  console.log(`[check-react-version] ${message}`);
}

const lockfile = readFileSync(resolve(ROOT, 'pnpm-lock.yaml'), 'utf-8');

// Every resolved react-dom instance carries a peer suffix naming the exact
// react instance it is bound to, e.g. `react-dom@19.3.0(react@19.3.0)`.
// Verify each binding pairs identical versions. This is precise: it does not
// care how many react versions coexist (e.g. a react-native-only example),
// only that no react-dom instance is bound to a mismatched react.
//
// The lookbehind excludes scoped/related names (@types/react-dom,
// eslint-plugin-react-dom, qrcode.react, ...). Versions may carry
// prerelease/build suffixes, so capture everything up to `(` or whitespace.
const bindingPattern = /(?<![\w/.-])react-dom@([0-9][^()\s]*)\(react@([^()\s]+)\)/g;

const bindings = [...lockfile.matchAll(bindingPattern)].map(([, dom, react]) => ({
  dom,
  react,
}));

const hasReactDom = /(?<![\w/.-])react-dom@[0-9]/.test(lockfile);

if (bindings.length === 0) {
  if (hasReactDom) {
    fail(
      'pnpm-lock.yaml contains react-dom but no `react-dom@X(react@Y)` peer bindings were found. ' +
        'The lockfile format may have changed; update scripts/check-react-version.mjs.',
    );
  }
  ok('No react-dom in pnpm-lock.yaml; nothing to check.');
  process.exit(0);
}

const mismatches = bindings.filter(({ dom, react }) => dom !== react);

if (mismatches.length > 0) {
  const details = mismatches
    .map(({ dom, react }) => `  react-dom@${dom} is bound to react@${react}`)
    .join('\n');
  fail(
    `Found react-dom instances bound to a different react version:\n${details}\n` +
      'react and react-dom must resolve to the exact same version. ' +
      'Run `pnpm update -r react react-dom` to realign them.',
  );
}

const versions = [...new Set(bindings.map(({ dom }) => dom))];
ok(`All react-dom bindings pair matching react versions (${versions.join(', ')}).`);
