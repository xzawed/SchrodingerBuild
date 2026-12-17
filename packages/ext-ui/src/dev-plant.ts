// Host files the M11 e2e steps plant, lock and take back (C7, C9, C11). No `vscode` here, so the tests run each of
// these on a temporary folder: what the harness did not make, it leaves where it is.
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { COMMIT_PLANT_HOOKS, INDEX_LOCK_TEXT, PLAIN_FILE_NAME, PLAIN_FILE_TEXT, isPlantedCommitFile, ownsIndexLock } from './dev-queue.js';

export type PlantFileResult = { ok: boolean; locked?: boolean; planted?: boolean; error?: string };

/** An fs error's code (`EEXIST`), else the error's name: never its message, which carries the path. */
function failName(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return code;
  return err instanceof Error ? err.name : 'error';
}

const readText = (path: string): Promise<string | undefined> => readFile(path, 'utf8').catch(() => undefined);

/** Anything at `path`, followed or not: only a missing entry is absent. */
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code !== 'ENOENT';
  }
}

/** C11: makes `lock` exclusively, as a host git holds it. An existing lock, anyone's, is not taken over. */
export async function lockIndexFile(lock: string): Promise<PlantFileResult> {
  try {
    await writeFile(lock, INDEX_LOCK_TEXT, { flag: 'wx' });
  } catch (err) {
    return { ok: false, error: failName(err) };
  }
  return { ok: true, locked: true };
}

/** Removes `lock` only when it is the one `lockIndexFile` wrote; anyone else's stays (`NotOurs`). */
export async function unlockIndexFile(lock: string): Promise<PlantFileResult> {
  const info = await lstat(lock).catch(() => undefined);
  if (info === undefined) return { ok: true, locked: false };
  if (!info.isFile() || !ownsIndexLock(await readText(lock))) return { ok: false, locked: true, error: 'NotOurs' };
  await rm(lock, { force: true });
  return { ok: true, locked: false };
}

/** C7: a plaintext-named file in the clone root, for a host `git add`. Never over an existing one. */
export async function plantPlainFileIn(clone: string): Promise<PlantFileResult> {
  try {
    await writeFile(join(clone, PLAIN_FILE_NAME), PLAIN_FILE_TEXT, { flag: 'wx' });
  } catch (err) {
    return { ok: false, error: failName(err) };
  }
  return { ok: true, planted: true };
}

/** Removes the plaintext-named file only when it holds what `plantPlainFileIn` wrote. */
export async function unplantPlainFileIn(clone: string): Promise<PlantFileResult> {
  const path = join(clone, PLAIN_FILE_NAME);
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined) return { ok: true, planted: false };
  if (!info.isFile() || (await readText(path)) !== PLAIN_FILE_TEXT) return { ok: false, planted: true, error: 'NotOurs' };
  await rm(path, { force: true });
  return { ok: true, planted: false };
}

/** C9: is any of the planted hook names already in `hooks`, or the gpg script at `gpgScript` (of any kind)? */
export async function commitPlantThere(hooks: string, gpgScript: string): Promise<boolean> {
  if (await present(gpgScript)) return true;
  for (const name of COMMIT_PLANT_HOOKS) if (await present(join(hooks, name))) return true;
  return false;
}

/** Writes the gpg script and the hooks of `commitPlant` (the caller checked `commitPlantThere` first). */
export async function writeCommitPlant(hooks: string, gpgScript: string, plant: { hooks: ReadonlyArray<readonly [string, string]>; gpgScript: string }): Promise<void> {
  await writeFile(gpgScript, plant.gpgScript, { mode: 0o755 });
  await mkdir(hooks, { recursive: true });
  for (const [name, text] of plant.hooks) await writeFile(join(hooks, name), text, { mode: 0o755 });
}

/** How many of `plant`'s hooks are in `hooks` exactly as written. */
export async function plantedCommitHooks(hooks: string, plant: { hooks: ReadonlyArray<readonly [string, string]> }): Promise<number> {
  let parts = 0;
  for (const [name, text] of plant.hooks) {
    const path = join(hooks, name);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isFile() === true && (await readText(path)) === text) parts += 1;
  }
  return parts;
}

/** `removed` a regular file with the plant's signature, `absent` nothing there, `kept` anything else (left alone). */
export async function removePlantedFile(path: string): Promise<'removed' | 'absent' | 'kept'> {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined) return 'absent';
  if (!info.isFile() || !isPlantedCommitFile(await readText(path))) return 'kept';
  await rm(path, { force: true });
  return 'removed';
}

/** Removes the planted hooks and gpg script; `kept` counts the hook names holding something without the signature. */
export async function removeCommitPlant(hooks: string, gpgScript: string): Promise<{ kept: number }> {
  let kept = 0;
  for (const name of COMMIT_PLANT_HOOKS) if ((await removePlantedFile(join(hooks, name))) === 'kept') kept += 1;
  await removePlantedFile(gpgScript);
  return { kept };
}
