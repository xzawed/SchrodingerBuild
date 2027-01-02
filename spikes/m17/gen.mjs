// gen.mjs <root> <trees> <files> [bytes]: ciphertext trees like a clone's (depth 3 folders, 10 files each), and one pack file per tree.
import { mkdirSync, writeFileSync, openSync, writeSync, closeSync, readFileSync, readdirSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { encryptFile, NameCipher } from './crypto.mjs';
const [root, trees, files, bytes = '4096'] = process.argv.slice(2);
const projectId = '11111111-2222-4333-8444-555555555555';
const nameKey = Buffer.alloc(32, 7), key = Buffer.alloc(32, 9);
const names = new NameCipher(nameKey);
for (let t = 0; t < +trees; t++) {
  const jobs = [];
  for (let i = 0; i < +files; i++) {
    const d = Math.floor(i / 10), rel = `src/mod${Math.floor(d / 20)}/part${d % 20}/file${i}.txt`;
    const enc = names.encryptPath(rel);
    jobs.push([enc, encryptFile({ key, projectId, dekVersion: 1, relPath: rel, plaintext: randomBytes(Math.round(+bytes / 2)).toString('hex').length ? Buffer.from(randomBytes(+bytes / 2).toString('hex')) : Buffer.alloc(0) })]);
  }
  const base = join(root, `t${t}`);
  for (const dir of new Set(jobs.map(([p]) => p.slice(0, p.lastIndexOf('/'))))) mkdirSync(join(base, dir), { recursive: true });
  for (let i = 0; i < jobs.length; i += 64) await Promise.all(jobs.slice(i, i + 64).map(([p, data]) => fsp.writeFile(join(base, p), data)));
}
console.log('generated', trees, 'x', files);
