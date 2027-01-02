// The helper's decryptTree as it is, and with every file read ahead `conc` at a time through its `readFile` seam.
import { decryptTree, readNoFollow } from '../../packages/cli/src/helper/tree.ts';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
const [root, conc = '1'] = process.argv.slice(2) as [string, string?];
const projectId = '11111111-2222-4333-8444-555555555555'; const nameKey = Buffer.alloc(32, 7), key = Buffer.alloc(32, 9);
const ready = new Map<string, Promise<Buffer>>(); const t = performance.now(); let listMs = 0;
if (+conc > 1) {
  const files: string[] = []; const walk = async (d: string): Promise<void> => { const es = await readdir(d, { withFileTypes: true }); await Promise.all(es.map((e) => (e.isDirectory() ? walk(join(d, e.name)) : void files.push(join(d, e.name))))); };
  await walk(root); listMs = Math.round(performance.now() - t); let at = 0;
  const next = (): Promise<void> | undefined => { const f = files[at++]; if (f === undefined) return; const p = readNoFollow(f); ready.set(f, p); return p.then(next); };
  for (let i = 0; i < +conc; i++) void next();
}
const r = await decryptTree({ cipherRoot: root, plainRoot: '/workspace/src', projectId, nameKey, getKey: () => key, readFile: async (p) => { for (;;) { const got = ready.get(p); if (got !== undefined) { ready.delete(p); return got; } if (+conc === 1) return readNoFollow(p); await new Promise((res) => setImmediate(res)); } } });
console.log(JSON.stringify({ mode: 'cli', conc: +conc, files: r.files, listMs, ms: Math.round(performance.now() - t) }));
