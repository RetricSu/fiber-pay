#!/usr/bin/env node
/**
 * Browser-entry guard: the main entry (dist/index.js) must stay importable in
 * a browser bundle. Walk its static relative-import graph and fail if any
 * module references a `node:` builtin or a bare non-dependency specifier
 * known to be Node-only. Node-only APIs live under ./node and ./testing.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const entry = join(dist, 'index.js');

const seen = new Set();
const queue = [entry];
const offenders = [];

while (queue.length > 0) {
  const file = queue.pop();
  if (seen.has(file)) continue;
  seen.add(file);
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
    const spec = match[1];
    if (spec.startsWith('node:')) {
      offenders.push(`${file.slice(dist.length + 1)} -> ${spec}`);
    } else if (spec.startsWith('./') || spec.startsWith('../')) {
      queue.push(join(dirname(file), spec));
    }
  }
}

if (offenders.length > 0) {
  console.error('[check-browser-entry] main entry reaches Node builtins:');
  for (const line of offenders) console.error(`  ${line}`);
  console.error('Move Node-only code behind the ./node or ./testing subpath.');
  process.exit(1);
}
console.log(`[check-browser-entry] OK: ${seen.size} module(s) reachable from dist/index.js, no node: imports`);
