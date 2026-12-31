#!/usr/bin/env node
/**
 * Browser-entry guard:
 * - `dist/index.js` must stay browser-safe (no `node:` imports) and must NOT
 *   pull in optional `@ckb-ccc/core`.
 * - `dist/ccc/index.js` must stay browser-safe (no `node:` imports).
 * Node-only APIs live under ./node and ./testing.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

function checkEntry(relativeEntry, { forbidCcc }) {
  const entry = join(dist, relativeEntry);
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
      } else if (forbidCcc && (spec === '@ckb-ccc/core' || spec.startsWith('@ckb-ccc/core/'))) {
        offenders.push(`${file.slice(dist.length + 1)} -> ${spec}`);
      } else if (spec.startsWith('./') || spec.startsWith('../')) {
        queue.push(join(dirname(file), spec));
      }
    }
  }

  if (offenders.length > 0) {
    console.error(`[check-browser-entry] ${relativeEntry} reaches forbidden imports:`);
    for (const line of offenders) console.error(`  ${line}`);
    process.exit(1);
  }
  console.log(
    `[check-browser-entry] OK: ${seen.size} module(s) reachable from dist/${relativeEntry}, no forbidden imports`,
  );
}

checkEntry('index.js', { forbidCcc: true });
checkEntry('ccc/index.js', { forbidCcc: false });
