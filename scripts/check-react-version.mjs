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

// Collect every resolved version of react / react-dom in the lockfile,
// e.g. `react@19.3.0:` package keys and `react-dom@19.2.4(react@19.3.0)`
// peer-suffixed references.
function resolvedVersions(pkgName) {
  const pattern = new RegExp(`(?<![\\w/.-])${pkgName}@(\\d+\\.\\d+\\.\\d+)`, 'g');
  const versions = new Set();
  for (const match of lockfile.matchAll(pattern)) {
    versions.add(match[1]);
  }
  return versions;
}

const reactVersions = resolvedVersions('react');
const reactDomVersions = resolvedVersions('react-dom');

if (reactVersions.size === 0) {
  fail('No resolved react version found in pnpm-lock.yaml');
}

for (const version of reactDomVersions) {
  if (!reactVersions.has(version)) {
    fail(
      `react-dom@${version} has no matching react@${version} in pnpm-lock.yaml. ` +
        `react (${[...reactVersions].join(', ')}) and react-dom (${[...reactDomVersions].join(', ')}) must resolve to the same version.`,
    );
  }
}

for (const version of reactVersions) {
  if (!reactDomVersions.has(version)) {
    fail(
      `react@${version} has no matching react-dom@${version} in pnpm-lock.yaml. ` +
        `react (${[...reactVersions].join(', ')}) and react-dom (${[...reactDomVersions].join(', ')}) must resolve to the same version.`,
    );
  }
}

ok(`react and react-dom are aligned at ${[...reactVersions].join(', ')}.`);
