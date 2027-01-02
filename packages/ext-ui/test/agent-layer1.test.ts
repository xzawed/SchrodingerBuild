// Opt-in Linux measurement of the rekey/import path without an editor.
// Run: SBUILD_AGENT_LAYER1=1 pnpm --filter sbuild-ui exec vitest run test/agent-layer1.test.ts
// Needs a working docker CLI. Brings up scripts/e2e/onprem.mjs and tears it down.
// Set SBUILD_E2E_HOSTNET=1 when the Docker bridge does not forward TCP between containers.
// Prints counts, versions and HTTP status codes only. Never a key, token or import path.
import { execFile } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { decryptFile, decryptPath, encryptFile, encryptPath, isEncrypted, parseHeader, zeroize } from '@sbuild/crypto';
import { ApiError, ServerClient } from '@sbuild/edit-client';
import { KeyRing, SyncEngine } from '@sbuild/sync';

const enabled = process.env.SBUILD_AGENT_LAYER1 === '1';
// `pnpm --filter sbuild-ui exec` runs with this package as the working directory.
const ROOT = join(process.cwd(), '..', '..');
const BASE = 'http://127.0.0.1:8080';
const ACCOUNTS = join(tmpdir(), 'sbuild-e2e', 'accounts.json');
const exec = promisify(execFile);

interface Account {
  email: string;
  password: string;
  totpSecret: string;
}

interface Report {
  layer: 1;
  host: 'linux';
  R1?: Record<string, unknown>;
  R2?: Record<string, unknown>;
  R3?: Record<string, unknown>;
  R4?: Record<string, unknown>;
  R5?: Record<string, unknown>;
  error?: string;
}

const report: Report = { layer: 1, host: 'linux' };
const cleanups: Array<() => Promise<void>> = [];

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function base32Decode(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of text.replace(/[\s=]/g, '').toUpperCase()) {
    const v = alphabet.indexOf(c);
    if (v < 0) throw new Error('bad base32');
    bits += v.toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

function hotp(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1]! & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function login(client: ServerClient, account: Account) {
  const attempt = () => client.login(account.email, account.password, hotp(account.totpSecret, Math.floor(Date.now() / 30_000)));
  try {
    return await attempt();
  } catch (err) {
    // The seed login may have just consumed this step. One wait, then the next step.
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
    await new Promise((resolve) => setTimeout(resolve, 30_000 - (Date.now() % 30_000) + 500));
    return await attempt();
  }
}

function isAccount(v: unknown): v is Account {
  if (v === null || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.email === 'string' && typeof o.password === 'string' && typeof o.totpSecret === 'string';
}

async function run(cmd: string, args: string[], opts: { timeout?: number; inherit?: boolean } = {}) {
  return await exec(cmd, args, {
    cwd: ROOT,
    timeout: opts.timeout,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...(opts.inherit ? { stdio: 'inherit' as const } : {}),
  });
}

async function statusOf(cmd: string, args: string[]): Promise<{ code: number; readOnly: boolean }> {
  try {
    await run(cmd, args);
    return { code: 0, readOnly: false };
  } catch (err) {
    const e = err as { code?: unknown; stderr?: unknown };
    const code = typeof e.code === 'number' ? e.code : 1;
    const stderr = typeof e.stderr === 'string' ? e.stderr : '';
    return { code, readOnly: /read-only file system|EROFS/i.test(stderr) };
  }
}

async function httpStatus(
  path: string,
  token: string,
  body: unknown,
): Promise<{ status: number; error?: string }> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-schrodinger-client': 'extension',
    },
    body: JSON.stringify(body),
    redirect: 'error',
  });
  const text = await res.text();
  let error: string | undefined;
  if (text !== '') {
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(parsed.error)) error = parsed.error;
    } catch {
      error = undefined;
    }
  }
  return error === undefined ? { status: res.status } : { status: res.status, error };
}

async function headerVersions(repo: string): Promise<{ versions: number[]; plain: number }> {
  const versions: number[] = [];
  let plain = 0;
  async function walk(rel: string): Promise<void> {
    for (const ent of await readdir(join(repo, rel), { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const child = rel === '' ? ent.name : `${rel}/${ent.name}`;
      if (ent.isDirectory()) await walk(child);
      else if (ent.isFile()) {
        const data = await readFile(join(repo, child));
        if (!isEncrypted(data)) plain += 1;
        else versions.push(parseHeader(data).dekVersion);
      }
    }
  }
  await walk('');
  versions.sort((a, b) => a - b);
  return { versions, plain };
}

async function plaintextHash(repo: string, repoRel: string, projectId: string, ring: KeyRing): Promise<string> {
  const data = await readFile(join(repo, repoRel));
  const plainRel = decryptPath(ring.nameKey, repoRel);
  const { plaintext } = decryptFile({
    data,
    relPath: plainRel,
    getKey: (pid, version) => (pid === projectId ? ring.get(version) : undefined),
  });
  try {
    return sha256(plaintext);
  } finally {
    zeroize(plaintext);
  }
}

async function digestTree(root: string, exclude: readonly string[]) {
  const { excludedBy, treeDigest } = await import('../src/dev-queue.js');
  const entries: Array<{ path: string; size: number; sha256: string }> = [];
  async function walk(rel: string): Promise<void> {
    for (const ent of await readdir(join(root, rel), { withFileTypes: true })) {
      if (ent.isSymbolicLink() || ent.name === '.git') continue;
      const child = rel === '' ? ent.name : `${rel}/${ent.name}`;
      if (excludedBy(child, exclude)) continue;
      if (ent.isDirectory()) await walk(child);
      else if (ent.isFile()) {
        const data = await readFile(join(root, child));
        entries.push({ path: child.normalize('NFC'), size: data.length, sha256: sha256(data) });
      }
    }
  }
  await walk('');
  return treeDigest(entries);
}

test.skipIf(!enabled)(
  'agent layer 1: server, docker mounts, and the sync engine',
  async () => {
    const out = process.env.SBUILD_LAYER1_OUT;
    try {
      await run('node', ['scripts/e2e/onprem.mjs', 'up'], { timeout: 20 * 60 * 1000, inherit: true });
      if (process.env.SBUILD_LAYER1_KEEP !== '1') {
        cleanups.push(async () => {
          await run('node', ['scripts/e2e/onprem.mjs', 'down'], { timeout: 3 * 60 * 1000, inherit: true }).catch(() => undefined);
        });
      }

      const accounts = JSON.parse(await readFile(ACCOUNTS, 'utf8')) as { projectId?: unknown; dev1?: unknown; dev2?: unknown };
      if (typeof accounts.projectId !== 'string' || !isAccount(accounts.dev1) || !isAccount(accounts.dev2)) {
        throw new Error('accounts file is missing the e2e project');
      }
      const projectId = accounts.projectId;
      const dev1 = accounts.dev1;
      const dev2 = accounts.dev2;
      const client = new ServerClient(BASE, { timeoutMs: 30_000 });

      const session1 = await login(client, dev1);
      const issued = await client.issueEditSession(session1.accessToken, projectId, randomUUID());
      const ring = new KeyRing(issued.nameKey, issued.dek);
      cleanups.push(async () => {
        ring.dispose();
        await client.endEditSession(issued.token).catch(() => undefined);
        await client.logout(session1.refreshToken).catch(() => undefined);
      });

      const work = await mkdtemp(join(tmpdir(), 'sbuild-layer1-'));
      cleanups.push(() => rm(work, { recursive: true, force: true }));
      const repo = join(work, 'repo');
      const ws = join(work, 'ws');
      await mkdir(repo);
      await mkdir(ws);
      await run('git', ['init', repo]);

      const plainRel = 'src/main.txt';
      const plain = Buffer.from('alpha\n');
      const before = sha256(plain);
      const repoRel = encryptPath(ring.nameKey, plainRel);
      const sealed = encryptFile({
        key: ring.get(issued.dek.version)!,
        projectId,
        dekVersion: issued.dek.version,
        relPath: plainRel,
        plaintext: plain,
      });
      zeroize(plain);
      await mkdir(dirname(join(repo, repoRel)), { recursive: true });
      await writeFile(join(repo, repoRel), sealed);

      await run('node', ['scripts/e2e/onprem.mjs', 'admin', 'rotate'], { timeout: 60_000, inherit: true });
      const active = await client.currentKeys(issued.token);
      ring.add(active.dek.version, active.dek.key);
      ring.setActive(active.dek.version);
      const beat = await client.heartbeat(issued.token);
      expect(beat.rekeyRequired).toBe(true);
      expect(beat.activeVersion).toBe(active.dek.version);

      const session2 = await login(client, dev2);
      const issued2 = await client.issueEditSession(session2.accessToken, projectId, randomUUID());
      cleanups.push(async () => {
        zeroize(issued2.dek.key);
        zeroize(issued2.nameKey);
        await client.releaseRekeyLease(issued2.token).catch(() => undefined);
        await client.endEditSession(issued2.token).catch(() => undefined);
        await client.logout(session2.refreshToken).catch(() => undefined);
      });
      await client.acquireRekeyLease(issued2.token);
      let acquireCode = '';
      let acquireStatus = 0;
      try {
        await client.acquireRekeyLease(issued.token);
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        acquireStatus = err.status;
        acquireCode = err.code;
      }
      const sessionComplete = await client.completeRekey(issued.token, active.dek.version).then(
        () => ({ status: 204, error: undefined as string | undefined }),
        (err: unknown) => {
          if (!(err instanceof ApiError)) throw err;
          return { status: err.status, error: err.code };
        },
      );
      const userComplete = await httpStatus(`/projects/${projectId}/rekey-complete`, session1.accessToken, {
        version: active.dek.version,
      });
      const held = await headerVersions(repo);
      report.R2 = {
        acquireStatus,
        acquireCode,
        sessionCompleteStatus: sessionComplete.status,
        sessionCompleteError: sessionComplete.error,
        userCompleteStatus: userComplete.status,
        userCompleteError: userComplete.error,
        headerVersions: held.versions,
        plain: held.plain,
      };
      expect(acquireStatus).toBe(409);
      expect(acquireCode).toBe('REKEY_IN_PROGRESS');
      expect(sessionComplete.status).toBe(409);
      expect(userComplete.status).toBe(409);
      expect(userComplete.error).toBe('REKEY_IN_PROGRESS');
      expect(held.versions).toEqual([issued.dek.version]);

      await client.releaseRekeyLease(issued2.token);
      const lease = await client.acquireRekeyLease(issued.token);
      expect(lease.activeVersion).toBe(active.dek.version);

      await writeFile(join(repo, 'plain.txt'), 'blocked\n');
      const engine = new SyncEngine({
        repoRoot: repo,
        workspaceRoot: ws,
        projectId,
        keys: ring,
        onIssue: () => undefined,
      });
      cleanups.push(async () => {
        await engine.dispose();
      });
      const blocked = await engine.rekeyRepo();
      const still = await client.heartbeat(issued.token);
      report.R3 = {
        failed: blocked.failed,
        rewritten: blocked.rewritten,
        completed: false,
        rekeyRequired: still.rekeyRequired,
      };
      expect(blocked.failed).toBeGreaterThan(0);
      expect(still.rekeyRequired).toBe(true);
      await rm(join(repo, 'plain.txt'));

      const done = await engine.rekeyRepo();
      const after = await plaintextHash(repo, repoRel, projectId, ring);
      const headers = await headerVersions(repo);
      const { rekeyVerdict } = await import('../src/rekey-rules.js');
      const verdict = rekeyVerdict(
        {
          version: done.version,
          rewritten: done.rewritten,
          current: done.current,
          unavailable: done.unavailable,
          unavailableVersions: [...done.unavailableVersions],
          newer: done.newer,
          changed: done.changed,
          failed: done.failed,
          missingVersions: [...done.missingVersions],
          skipped: done.skipped,
        },
        { leaseVersion: lease.activeVersion, destroyed: new Set() },
      );
      expect(verdict).toBe('complete');
      await client.completeRekey(issued.token, done.version);
      const cleared = await client.heartbeat(issued.token);
      report.R1 = {
        version: done.version,
        rewritten: done.rewritten,
        current: done.current,
        failed: done.failed,
        plaintextHashUnchanged: before === after,
        headerVersions: headers.versions,
        plain: headers.plain,
        rekeyRequired: cleared.rekeyRequired,
      };
      expect(before).toBe(after);
      expect(headers.plain).toBe(0);
      expect(headers.versions.every((v) => v === active.dek.version)).toBe(true);
      expect(cleared.rekeyRequired).toBe(false);
      await engine.dispose();

      const { cloneIsEmpty } = await import('../src/repo.js');
      const { containerName, runArgs } = await import('../src/container.js');
      const { sbuildSeccompJson } = await import('../../../scripts/lib/seccomp.mjs');
      const busy = await mkdtemp(join(tmpdir(), 'sbuild-layer1-busy-'));
      cleanups.push(() => rm(busy, { recursive: true, force: true }));
      await run('git', ['init', busy]);
      await writeFile(join(busy, 'README'), 'x\n');
      const namesBefore = (await run('docker', ['ps', '-aq'])).stdout.trim();
      const empty = await cloneIsEmpty(busy);
      const namesAfter = (await run('docker', ['ps', '-aq'])).stdout.trim();
      report.R5 = { cloneEmpty: empty, containerCreated: namesBefore !== namesAfter };
      expect(empty).toBe(false);
      expect(namesBefore).toBe(namesAfter);

      const source = await mkdtemp(join(tmpdir(), 'sbuild-layer1-src-'));
      const targetRepo = await mkdtemp(join(tmpdir(), 'sbuild-layer1-repo-'));
      const targetWs = await mkdtemp(join(tmpdir(), 'sbuild-layer1-ws-'));
      const drafts = await mkdtemp(join(tmpdir(), 'sbuild-layer1-drafts-'));
      const ignored = await mkdtemp(join(tmpdir(), 'sbuild-layer1-ignored-'));
      const outbox = await mkdtemp(join(tmpdir(), 'sbuild-layer1-outbox-'));
      for (const dir of [source, targetRepo, targetWs, drafts, ignored, outbox]) cleanups.push(() => rm(dir, { recursive: true, force: true }));
      await run('git', ['init', source]);
      await run('git', ['init', targetRepo]);
      await mkdir(join(source, 'sub'));
      await writeFile(join(source, 'a.txt'), 'hello\n');
      await writeFile(join(source, 'sub', 'b.txt'), 'world\n');
      await writeFile(join(source, '.gitignore'), 'ignored.log\n');
      await writeFile(join(source, 'ignored.log'), 'nope\n');
      await symlink('a.txt', join(source, 'link.txt'));
      const sourceDigest = await digestTree(source, ['ignored.log']);

      const imageDir = await mkdtemp(join(tmpdir(), 'sbuild-layer1-image-'));
      cleanups.push(() => rm(imageDir, { recursive: true, force: true }));
      await copyFile(join(ROOT, 'images/common/sbuild-watch'), join(imageDir, 'sbuild-watch'));
      await writeFile(
        join(imageDir, 'Dockerfile'),
        [
          'FROM debian:bookworm-slim',
          'RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*',
          'COPY sbuild-watch /usr/local/bin/sbuild-watch',
          'RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /repo /workspace',
          'LABEL io.sbuild.dev-image=1 io.sbuild.lang=go',
          '',
        ].join('\n'),
      );
      await run('docker', ['build', '-t', 'sbuild-layer1:local', imageDir], { timeout: 10 * 60 * 1000, inherit: true });

      // The product's profile (seccomp plan Task 2), written where Docker can read it.
      const seccompProfile = join(imageDir, 'seccomp.json');
      await writeFile(seccompProfile, sbuildSeccompJson());
      const cloneId = randomUUID();
      const name = containerName(cloneId);
      const args = runArgs({
        name,
        image: 'sbuild-layer1:local',
        projectId,
        cloneId,
        startId: randomUUID(),
        repoPath: targetRepo,
        draftsPath: drafts,
        ignoredPath: ignored,
        outboxPath: outbox,
        kind: 'code',
        arch: 'amd64',
        importPath: source,
        seccompProfile,
      });
      cleanups.push(async () => {
        await run('docker', ['rm', '-f', name]).catch(() => undefined);
      });
      await run('docker', args, { timeout: 60_000 });
      const mounts = JSON.parse((await run('docker', ['inspect', '--format', '{{json .Mounts}}', name])).stdout) as Array<{
        Destination?: string;
        RW?: boolean;
      }>;
      const imported = mounts.find((m) => m.Destination === '/import');
      const write = await statusOf('docker', ['exec', name, 'touch', '/import/probe']);
      const importer = new SyncEngine({
        repoRoot: targetRepo,
        workspaceRoot: targetWs,
        projectId,
        keys: ring,
        onIssue: () => undefined,
      });
      cleanups.push(async () => {
        await importer.dispose();
      });
      const importedResult = await importer.importFrom(source);
      const workspaceDigest = await digestTree(targetWs, []);
      const sourceAfter = await digestTree(source, ['ignored.log']);
      report.R4 = {
        importMountRW: imported?.RW ?? null,
        writeExit: write.code,
        writeReadOnly: write.readOnly,
        files: importedResult.files,
        ignored: importedResult.ignored,
        skipped: importedResult.skipped,
        digestEqual: workspaceDigest.digest === sourceDigest.digest && sourceAfter.digest === sourceDigest.digest,
        digestFiles: workspaceDigest.files,
      };
      expect(imported?.RW).toBe(false);
      expect(write.code).not.toBe(0);
      expect(write.readOnly).toBe(true);
      expect(importedResult.files).toBe(3);
      expect(importedResult.ignored).toBe(1);
      expect(importedResult.skipped).toBe(1);
      expect(workspaceDigest.digest).toBe(sourceDigest.digest);
      expect(sourceAfter.digest).toBe(sourceDigest.digest);
      await importer.dispose();
    } catch (err) {
      report.error = err instanceof Error ? err.name : 'error';
      throw err;
    } finally {
      const outPath = out ?? join(tmpdir(), 'sbuild-layer1-report.json');
      await writeFile(outPath, `${JSON.stringify(report)}\n`).catch(() => undefined);
      for (const fn of cleanups.reverse()) await fn().catch(() => undefined);
    }
  },
  25 * 60 * 1000,
);
