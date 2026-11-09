// Registered only when SBUILD_LAYER2=1. Extension-host tests use it to observe the document tracker
// and to seal an untitled editor with DraftStore. It returns counts and booleans, never text, hashes
// or keys. Production does not set the variable, and the command is not in package.json.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DraftStore, KeyRing, sha256hex } from '@sbuild/sync';
import * as vscode from 'vscode';
import type { CleanHashes } from './session.js';

const PROJECT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNTITLED = /^Untitled-\d{1,6}$/;

let ring: KeyRing | undefined;

function layerDir(): string | undefined {
  const dir = process.env.SBUILD_LAYER2_DIR;
  if (dir === undefined || !isAbsolute(dir) || dir.includes('\0') || dir.length > 4096) return undefined;
  return dir;
}

function projectId(): string | undefined {
  const id = process.env.SBUILD_LAYER2_PROJECT;
  return id !== undefined && PROJECT.test(id) ? id : undefined;
}

async function docState(hashes: CleanHashes): Promise<Record<string, boolean>> {
  const doc = vscode.window.activeTextEditor?.document;
  if (doc === undefined || doc.uri.scheme !== 'file') return { open: false };
  const base = hashes.baseOf(doc.uri.toString());
  const textHash = sha256hex(Buffer.from(doc.getText(), 'utf8'));
  let diskHash: string | undefined;
  try {
    diskHash = sha256hex(await readFile(doc.uri.fsPath));
  } catch {
    diskHash = undefined;
  }
  return {
    open: true,
    dirty: doc.isDirty,
    hasBase: base !== undefined,
    baseMatchesText: base === textHash,
    baseMatchesDisk: base !== undefined && base === diskHash,
  };
}

function untitledInputs(): Array<{ untitledName: string; text: string }> {
  const out: Array<{ untitledName: string; text: string }> = [];
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme !== 'untitled') continue;
    const text = doc.getText();
    if (text.length === 0) continue;
    const name = doc.uri.path.split('/').pop() || 'Untitled';
    if (!UNTITLED.test(name)) continue;
    out.push({ untitledName: name, text });
  }
  return out;
}

async function writeDrafts(): Promise<Record<string, number | boolean | string>> {
  const dir = layerDir();
  const project = projectId();
  if (dir === undefined || project === undefined) return { ok: false, error: 'env' };
  const drafts = untitledInputs();
  if (drafts.length === 0) return { ok: false, untitled: 0 };
  ring?.dispose();
  ring = new KeyRing(randomBytes(32), { version: 1, key: randomBytes(32) });
  const draftsRoot = join(dir, 'drafts');
  const workspaceRoot = join(dir, 'ws');
  await mkdir(draftsRoot, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });
  const store = new DraftStore({
    draftsRoot,
    workspaceRoot,
    projectId: project,
    keys: ring,
    isIgnored: async () => false,
  });
  const saved = await store.write(drafts);
  return { ok: saved.failed === 0, untitled: drafts.length, saved: saved.saved, failed: saved.failed };
}

async function destroyDrafts(): Promise<Record<string, number | boolean | string>> {
  const dir = layerDir();
  const project = projectId();
  if (dir === undefined || project === undefined || ring === undefined) return { ok: false, error: 'env' };
  ring.dispose();
  ring = undefined;
  const next = new KeyRing(randomBytes(32), { version: 2, key: randomBytes(32) });
  try {
    const store = new DraftStore({
      draftsRoot: join(dir, 'drafts'),
      workspaceRoot: join(dir, 'ws'),
      projectId: project,
      keys: next,
      isIgnored: async () => false,
    });
    const restored = await store.restore({ destroyedVersions: [1] });
    const left = (await readdir(join(dir, 'drafts'))).length;
    return {
      ok: true,
      discarded: restored.discarded,
      copies: restored.copies.length,
      inPlace: restored.inPlace.length,
      kept: restored.kept,
      filesLeft: left,
    };
  } finally {
    next.dispose();
  }
}

/** Counts and booleans for the extension-host measurement. No document text leaves this function. */
export function registerLayer2(hashes: CleanHashes): vscode.Disposable {
  return vscode.commands.registerCommand('sbuild.ws.layer2', async (op: unknown) => {
    try {
      if (op === 'doc') return { ok: true, ...(await docState(hashes)) };
      if (op === 'draft') return await writeDrafts();
      if (op === 'destroy') return await destroyDrafts();
      return { ok: false, error: 'op' };
    } catch {
      return { ok: false, error: 'failed' };
    }
  });
}
