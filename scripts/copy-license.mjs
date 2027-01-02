#!/usr/bin/env node
// Copies the repository's LICENSE into the extension package this is started in, before vsce packs it: a VSIX is handed
// out without the repository. Git ignores the copy. check-vsix-resources.mjs checks both packed files.
// Usage: node ../../scripts/copy-license.mjs   (from the package's folder; its package script)
import { copyFileSync } from 'node:fs';

copyFileSync(new URL('../LICENSE', import.meta.url), 'LICENSE');
