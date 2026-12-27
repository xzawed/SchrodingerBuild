import { describe, expect, it } from 'vitest';
import { REDACTED, formatLogLine, redactRecord, stepRecord } from '../src/dev-log.js';
import { treeDigest } from '../src/dev-queue.js';
import { BUTTONS, INPUT_IDS, MESSAGE_IDS, PICK_FOLDER_IDS, PICK_IDS } from '../src/prompt-ids.js';

// W8 e2e: a 32-character notice id was logged as [redacted] (token-shaped), so `launch --expect-prompt` could not
// see it although the notice was shown. Every prompt id, and every button choice id, must reach the log as itself.
describe('prompt ids in the dev log', () => {
  it.each([...INPUT_IDS, ...PICK_IDS, ...PICK_FOLDER_IDS, ...MESSAGE_IDS])('%s is logged as itself', (id) => {
    expect(redactRecord({ type: 'prompt', id })).toEqual({ type: 'prompt', id });
  });

  it.each(Object.values(BUTTONS).flatMap((choices) => Object.keys(choices)))('choice %s is logged as itself', (choice) => {
    expect(redactRecord({ type: 'prompt', choice })).toEqual({ type: 'prompt', choice });
  });
});

const HASH = 'a'.repeat(64);

describe('dev log redaction', () => {
  it('keeps step names, counts, booleans, codes, versions and ISO times', () => {
    const rec = {
      type: 'step',
      step: 'waitFor',
      index: 3,
      ok: false,
      error: 'ApiError',
      code: 'INVALID_CREDENTIALS',
      wsVersion: '0.1.0',
      remoteName: 'attached-container',
      id: 'endNotice.container_gone',
      at: '2026-11-02T03:48:00.000Z',
    };
    expect(redactRecord(rec)).toEqual(rec);
  });

  it('redacts paths, e-mail addresses, free text and token-shaped strings', () => {
    const out = redactRecord({
      win: 'D:\\Source\\repo\\main.go',
      posix: '/workspace/secret-name.go',
      rel: 'pkg/main.go',
      email: 'dev@example.com',
      text: 'hello world',
      token: 'A'.repeat(43),
      b64: 'abcdEFGH1234abcdEFGH1234abcdEFGH1234abcdEFG',
      canary: 'f'.repeat(48),
    });
    for (const v of Object.values(out)) expect(v).toBe(REDACTED);
  });

  it('hash keys accept only SHA-256 hex, also inside arrays', () => {
    expect(redactRecord({ sha256: HASH, combined: 'b'.repeat(64), hashes: [HASH, 'c'.repeat(48), 'x'] })).toEqual({
      sha256: HASH,
      combined: 'b'.repeat(64),
      hashes: [HASH, REDACTED, REDACTED],
    });
    expect(redactRecord({ other: HASH }).other).toBe(REDACTED);
  });

  it('a treeDigest result reaches the log, so the digests of two steps can be compared', () => {
    const result = treeDigest([]);
    expect(redactRecord({ ...result })).toEqual({ files: 0, digest: result.digest });
    expect(redactRecord({ digest: 'not-a-digest' })).toEqual({ digest: REDACTED });
  });

  it('recurses into objects, drops unsafe keys and undefined values, caps depth', () => {
    const out = redactRecord({
      settings: { 'files.autoSave': { effective: 'afterDelay', globalValue: undefined, workspaceValue: 1000 } },
      'C:\\path key': 1,
      deep: { a: { b: { c: { d: { e: { f: 1 } } } } } },
      notFinite: Number.NaN,
    });
    expect(out.settings).toEqual({ 'files.autoSave': { effective: 'afterDelay', workspaceValue: 1000 } });
    expect(out.droppedKeys).toBe(1);
    expect(JSON.stringify(out.deep)).toContain(REDACTED);
    expect(out.notFinite).toBeNull();
  });

  it('formats one JSON line with ts first', () => {
    const line = formatLogLine({ type: 'mark', label: 'x' }, new Date('2026-11-02T00:00:00.000Z'));
    expect(line.endsWith('\n')).toBe(true);
    expect(Object.keys(JSON.parse(line))).toEqual(['ts', 'type', 'label']);
    expect(JSON.parse(line).ts).toBe('2026-11-02T00:00:00.000Z');
  });

  it('decides a long location that is not allowed at once', () => {
    // 30 characters are enough to tell: trying every split of a run would take seconds here and double with each one.
    const path = `${' '.repeat(30)}~`;
    const start = performance.now();
    expect(redactRecord({ path })).toEqual({ path: REDACTED });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('keeps a redacted relative location path and still redacts every other path-shaped string', () => {
    const kept = ['Cursor/logs/<canary>.log', 'User/workspaceStorage/0123456789abcdef0123456789abcdef/state.vscdb', 'a/d?.txt'];
    for (const path of kept) {
      expect(JSON.parse(formatLogLine({ path })).path).toBe(path);
    }
    for (const path of ['C:/Users/x', 'a\\b', '../x', '/abs', 'a/../b', 'a//b', 'x=y', 'a;b', 'a,b', 'a<b', 'a>b']) {
      expect(JSON.parse(formatLogLine({ path })).path).toBe(REDACTED);
    }
    expect(JSON.parse(formatLogLine({ note: kept[0] })).note).toBe(REDACTED);
  });
});

describe('step record', () => {
  it("keeps the step's own fields whatever its result holds", () => {
    const own = { index: 7, step: 'historyOpen', durationMs: 12, messages: ['gitCommitted'] };
    const record = stepRecord(own, { ok: true, opened: true, index: 0, type: 'x', step: 'y', durationMs: 1, messages: [] });
    expect(record).toEqual({ type: 'step', ...own, ok: true, opened: true });
    expect(Object.keys(record).slice(0, 5)).toEqual(['type', 'index', 'step', 'durationMs', 'messages']);
  });
});
