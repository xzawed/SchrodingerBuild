import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import ignore from 'ignore';
import { TEMP_PREFIX, errorCode } from './fs-util.js';

type Matchers = Map<string, ReturnType<typeof ignore>>;

function alwaysIgnored(segments: string[]): boolean {
  return segments.includes('.git') || (segments.at(-1)?.startsWith(TEMP_PREFIX) ?? false);
}

// The deepest .gitignore with a matching rule decides, as in git.
function matchesItself(matchers: Matchers, segments: string[], isDir: boolean): boolean {
  for (let depth = segments.length - 1; depth >= 0; depth--) {
    const matcher = matchers.get(segments.slice(0, depth).join('/'));
    if (!matcher) continue;
    const rel = segments.slice(depth).join('/') + (isDir ? '/' : '');
    let result;
    try {
      result = matcher.test(rel);
    } catch {
      continue;
    }
    if (result.ignored) return true;
    if (result.unignored) return false;
  }
  return false;
}

// Git cannot re-include a path whose parent folder is excluded, so every prefix is checked.
function ignoredBy(matchers: Matchers, segments: string[], isDir: boolean): boolean {
  for (let i = 1; i <= segments.length; i++) {
    if (matchesItself(matchers, segments.slice(0, i), i < segments.length || isDir)) return true;
  }
  return false;
}

export class IgnoreRules {
  private readonly workspaceRoot: string;
  private matchers: Matchers = new Map();
  /** Text of each `.gitignore` from the last `reload` or `add`, keyed by its directory (`''` is the root). */
  private texts = new Map<string, string>();

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
  }

  /** Re-reads every .gitignore in the workspace, skipping folders that are already ignored. */
  async reload(): Promise<void> {
    const matchers: Matchers = new Map();
    const texts = new Map<string, string>();
    const walk = async (rel: string): Promise<void> => {
      let entries;
      try {
        entries = await fsp.readdir(join(this.workspaceRoot, rel), { withFileTypes: true });
      } catch (err) {
        if (['ENOENT', 'ENOTDIR'].includes(errorCode(err) ?? '')) return;
        throw err;
      }
      const gitignore = entries.find((e) => e.name === '.gitignore' && e.isFile());
      if (gitignore) {
        const text = await fsp.readFile(join(this.workspaceRoot, rel, '.gitignore'), 'utf8');
        texts.set(rel, text);
        matchers.set(rel, ignore({ ignorecase: false }).add(text));
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
        const segments = childRel.split('/');
        if (alwaysIgnored(segments) || ignoredBy(matchers, segments, true)) continue;
        await walk(childRel);
      }
    };
    await walk('');
    this.matchers = matchers;
    this.texts = texts;
  }

  /** Text loaded for `<dirRel>/.gitignore`, or `undefined` when that directory had none. */
  loadedText(dirRel: string): string | undefined {
    return this.texts.get(dirRel);
  }

  /**
   * Adds the rules of `<dirRel>/.gitignore`, for a walk that reads the files itself (parents before children,
   * skipping ignored folders, as `reload` does).
   */
  add(dirRel: string, text: string): void {
    this.texts.set(dirRel, text);
    this.matchers.set(dirRel, ignore({ ignorecase: false }).add(text));
  }

  isIgnored(plainRel: string, isDir: boolean): boolean {
    const segments = plainRel.split('/').filter((s) => s !== '');
    if (segments.length === 0) return false;
    return alwaysIgnored(segments) || ignoredBy(this.matchers, segments, isDir);
  }
}
