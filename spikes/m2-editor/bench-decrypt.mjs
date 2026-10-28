// Spike-only: measure M1 decryptFile throughput over a generated tree.
// Prereq: pnpm --filter @sbuild/crypto build
// Usage: node bench-decrypt.mjs <dir> [runs=5]
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { decryptFile, encryptFile, generateKey } from '../../packages/crypto/dist/index.js';

const dir = resolve(process.argv[2] ?? '');
if (!process.argv[2]) {
  console.error('usage: node bench-decrypt.mjs <dir> [runs]');
  process.exit(2);
}
const runs = Number(process.argv[3] ?? 5);

function walk(d) {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
  );
}

const key = generateKey();
const projectId = randomUUID();
const dekVersion = 1;
const files = walk(dir).map((abs) => {
  const relPath = relative(dir, abs).split(sep).join('/');
  const plaintext = readFileSync(abs);
  return { relPath, size: plaintext.length, data: encryptFile({ key, projectId, dekVersion, relPath, plaintext }) };
});
const totalBytes = files.reduce((n, f) => n + f.size, 0);
const getKey = (pid, v) => (pid === projectId && v === dekVersion ? key : undefined);

const times = [];
for (let r = 0; r < runs; r++) {
  const t0 = process.hrtime.bigint();
  let out = 0;
  for (const f of files) out += decryptFile({ data: f.data, relPath: f.relPath, getKey }).plaintext.length;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (out !== totalBytes) throw new Error('size mismatch');
  times.push(+ms.toFixed(1));
}
const sorted = [...times].sort((a, b) => a - b);
const median = sorted[Math.floor(sorted.length / 2)];
console.log(
  JSON.stringify({
    files: files.length,
    totalBytes,
    runsMs: times,
    medianMs: median,
    mbPerSec: +(totalBytes / 1048576 / (median / 1000)).toFixed(1),
    node: process.version,
  }),
);
