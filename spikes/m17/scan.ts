// WS.start as the product runs it: the key version scan first, then the engine. Each part timed.
import { nodeFs, KeyRing, SyncEngine, scanRepoVersions } from '@sbuild/sync';
const root = process.argv[2]!; const projectId = '11111111-2222-4333-8444-555555555555'; const ms = (t: number) => Math.round(performance.now() - t);
let t = performance.now(); const scan: any = await (scanRepoVersions as any)(...(process.env.SCAN_ARGS === 'fs' ? [nodeFs, root, projectId] : [root, projectId])); const scanMs = ms(t);
const engine = new SyncEngine({ repoRoot: root, workspaceRoot: '/workspace', projectId, keys: new KeyRing(Buffer.alloc(32, 7), { version: 1, key: Buffer.alloc(32, 9) }), onIssue: () => {}, repoWriter: { removeTemps: async () => 0, apply: async () => { throw new Error('none'); } } as any, batch: { maxOps: 64, maxBytes: 8 << 20 } });
t = performance.now(); const { files } = await engine.initialLoad(); const loadMs = ms(t); t = performance.now(); await engine.fullRescan();
console.log(JSON.stringify({ mode: 'scan-then-engine', scan: JSON.stringify(scan).slice(0, 80), scanMs, files, loadMs, rescanMs: ms(t) })); process.exit(0);
