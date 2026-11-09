#!/usr/bin/env node
// The UI bundle compares the running workspace extension with this version.
// Release CI fails when the packaged bundle does not carry the workspace package version.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(readFileSync(join(root, 'packages/ext-workspace/package.json'), 'utf8')).version;
const bundle = readFileSync(join(root, 'packages/ext-ui/dist/extension.cjs'), 'utf8');
if (typeof version !== 'string' || version === '' || !bundle.includes(JSON.stringify(version))) {
  console.error('check-ws-version: the UI bundle is missing the workspace extension version');
  process.exit(1);
}
console.log(`check-ws-version: ${version}`);
