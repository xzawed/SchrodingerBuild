// M13 Task 11: the measurement queues (scripts/e2e/m13/queue-*.json, made by scripts/e2e/m13.mjs). They parse, and each
// schrodinger.yml they write gives the start the queue expects, as far as it is decided before Docker: the file's
// stops through the product's own reading (readProjectConfigFile → planStart), a cache path clash through
// planTargetTmpfs. The rest (musl, VOLUME, a broken build…) are Docker's to find, measured in Task 12.
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { encryptFile, encryptPath } from '@sbuild/crypto';
import { planTargetTmpfs } from '../src/container.js';
import { parseQueue, type Step } from '../src/dev-queue.js';
import { planStart } from '../src/dev-target.js';
import { DEV_TARGET_STOP_IDS } from '../src/dev-target-notices.js';
import { readProjectConfigFile } from '../src/project-config-host.js';

const repo = join(__dirname, '..', '..', '..');
const dir = join(repo, 'scripts', 'e2e', 'm13');
const fixture = join(repo, 'scripts', 'e2e', 'fixtures', 'm13', 'cpp-target');
const files = readdirSync(dir).filter((f) => /^queue-.*\.json$/.test(f)).sort();
const PROJECT = '0123abcd-4567-89ab-cdef-0123456789ab';
const NAME_KEY = Buffer.alloc(32, 3);
const KEY = Buffer.alloc(32, 2);

const fill = (text: string) =>
  text
    .replace(/"\{\{file:[a-z0-9.-]+\}\}"/g, '"true"')
    .replace(/\{\{projectId\}\}/g, PROJECT)
    .replace(/\{\{devCacheVolume:[a-z-]+\}\}/g, 'sbuild-devcache-0123abcd-pip')
    .replace(/\{\{(m13Fixture|temp|localAppData|clone)\}\}/g, '/m13/stand-in')
    .replace(/\{\{[A-Za-z]+\}\}/g, 'x');
const queueOf = (f: string) => parseQueue(JSON.parse(fill(readFileSync(join(dir, f), 'utf8'))));

function fixtureDockerfiles(at = fixture): string[] {
  return readdirSync(at, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? fixtureDockerfiles(join(at, e.name)) : e.name.endsWith('.Dockerfile') ? [relative(fixture, join(at, e.name)).replaceAll('\\', '/')] : [],
  );
}

const temps: string[] = [];
afterAll(async () => {
  for (const t of temps.splice(0)) await rm(t, { recursive: true, force: true });
});

async function sealedAt(clone: string, rel: string, plaintext: Buffer): Promise<void> {
  const path = join(clone, ...encryptPath(NAME_KEY, rel).split('/'));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, encryptFile({ key: KEY, projectId: PROJECT, dekVersion: 1, relPath: rel, plaintext }));
}

/** A clone of the fixture's Dockerfiles with this schrodinger.yml, read and planned as a start reads and plans it. */
async function plan(yml: string) {
  const clone = await mkdtemp(join(tmpdir(), 'sbuild-m13-queue-'));
  temps.push(clone);
  for (const rel of fixtureDockerfiles()) await sealedAt(clone, rel, readFileSync(join(fixture, rel)));
  await sealedAt(clone, 'schrodinger.yml', Buffer.from(yml, 'utf8'));
  const read = await readProjectConfigFile({ clonePath: clone, projectId: PROJECT, nameKey: NAME_KEY, keyFor: async (v) => (v === 1 ? KEY : undefined) });
  return planStart(read, { skipTarget: false });
}

const ymlWrites = (steps: Step[]) => steps.flatMap((s) => (s.step === 'writeFile' && s.path === 'schrodinger.yml' ? [s.content] : []));

// Many plans in one test: over 4 s in a full run, close to Vitest's 5 s.
const TEST_MS = 30_000;

describe('M13 queue templates', () => {
  it('there is one template per item of design 7.2, in run order', () => {
    expect(files).toEqual([
      'queue-01-import.json',
      'queue-02-e1-e2.json',
      'queue-03-e3.json',
      'queue-04-e4.json',
      'queue-05-e5.json',
      'queue-06-e6.json',
      'queue-07-e7.json',
      'queue-08-e8.json',
      'queue-09-e10.json',
      'queue-10-e11.json',
      'queue-11-e12.json',
      'queue-12-e13.json',
      'queue-13-e9-scan.json',
    ]);
  });
  for (const f of files) {
    it(`${f} parses`, () => {
      expect(queueOf(f).steps.length).toBeGreaterThan(0);
    });
  }

  it('each E5 file stops before Docker with its stop, or leaves the stop to Docker', async () => {
    const steps = queueOf('queue-05-e5.json').steps;
    const cases: Array<{ yml: string; stop: string }> = [];
    let yml: string | undefined;
    for (const s of steps) {
      if (s.step === 'writeFile' && s.path === 'schrodinger.yml') yml = s.content;
      if (s.step === 'startEditing' && s.expectStop !== undefined) cases.push({ yml: yml as string, stop: s.expectStop });
    }
    expect(cases).toHaveLength(20);
    const fileStops = new Set(['projectConfigInvalid', 'devTargetConfigInvalid', 'devTargetNeedsLanguage', 'devTargetDockerfileUnreadable']);
    for (const c of cases) {
      expect([...DEV_TARGET_STOP_IDS, 'projectConfigInvalid']).toContain(c.stop);
      const p = await plan(c.yml);
      if (fileStops.has(c.stop)) {
        expect(p, c.stop).toMatchObject({ kind: 'stop', id: c.stop });
        continue;
      }
      // Docker's to find: the start goes on to the target, and its cache paths clash only where the stop says so.
      expect(p.kind, c.stop).toBe('go');
      const target = p.kind === 'go' ? p.start.target : undefined;
      expect(target, c.stop).toBeDefined();
      const tmpfs = planTargetTmpfs({ caches: target!.target.build.caches, writable: target!.target.build.writable, devCaches: [] });
      expect(tmpfs.kind, c.stop).toBe(c.stop === 'devTargetMountClash' ? 'clash' : 'ok');
    }
  }, TEST_MS);

  it('every other file a queue writes starts with no stop, on the target when it names one', async () => {
    for (const f of files.filter((x) => x !== 'queue-05-e5.json')) {
      for (const yml of ymlWrites(queueOf(f).steps)) {
        const p = await plan(yml);
        expect(p.kind, f).toBe('go');
        if (p.kind !== 'go') continue;
        expect(p.notices, f).toEqual([]);
        expect(p.start.target !== undefined, f).toBe(/^dev: \{target:/m.test(yml));
        if (p.start.target === undefined) continue;
        expect(p.start.target.lang, f).toBe('cpp');
        const devCaches = p.start.config?.dev?.caches ?? [];
        expect(planTargetTmpfs({ caches: p.start.target.target.build.caches, writable: p.start.target.target.build.writable, devCaches }).kind, f).toBe('ok');
      }
    }
  }, TEST_MS);

  it('the fixture schrodinger.yml starts on the target app with its cache as a tmpfs', async () => {
    const p = await plan(readFileSync(join(fixture, 'schrodinger.yml'), 'utf8'));
    expect(p).toMatchObject({ kind: 'go', notices: [] });
    const target = p.kind === 'go' ? p.start.target : undefined;
    expect(target?.target.build.caches).toEqual(['/cache/deps']);
    expect(target?.dockerfile).toBe(readFileSync(join(fixture, 'build.Dockerfile'), 'utf8'));
    expect(planTargetTmpfs({ caches: ['/cache/deps'], writable: [], devCaches: [] })).toEqual({ kind: 'ok', tmpfs: ['/cache/deps'] });
  });
});
