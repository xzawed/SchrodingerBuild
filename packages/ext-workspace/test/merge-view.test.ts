import { expect, test, vi } from 'vitest';
import { MERGE_VIEW_WAITS_MS, type MergedDocument, mergeViewNotice, showsMerged } from '../src/merge-view.js';

const DISK = '<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n';
const OLD = 'a\n';

/** An open document over a merged file; `reads`: how many reverts or waits it takes the editor to have the disk's text. */
function doc(o: { text?: string; disk?: string; dirty?: boolean; active?: boolean; reverts?: number; waits?: number }) {
  const state = { text: 'text' in o ? o.text : OLD, disk: 'disk' in o ? o.disk : DISK, dirty: o.dirty ?? false, active: o.active ?? true };
  let reverts = 0;
  let waits = 0;
  const load = () => {
    state.text = state.disk;
  };
  const fake = {
    text: () => state.text,
    dirty: () => state.dirty,
    active: () => state.active,
    disk: vi.fn(async () => state.disk),
    focus: vi.fn(async () => {}),
    revert: vi.fn(async () => {
      if (++reverts === (o.reverts ?? 1)) load();
    }),
    changed: vi.fn(async (_ms: number) => {
      if (++waits === o.waits) load();
    }),
  } satisfies MergedDocument;
  return { fake, state };
}

test('an editor that has the merged text already is left alone', async () => {
  for (const text of [DISK, DISK.replaceAll('\n', '\r\n')]) {
    const { fake } = doc({ text });
    expect(await showsMerged(fake)).toBe('shown');
    expect(fake.revert).not.toHaveBeenCalled();
    expect(fake.changed).not.toHaveBeenCalled();
  }
  // The editor leaves a BOM out and gives mixed line ends as one.
  const { fake } = doc({ text: 'a\nb\nc\n', disk: '\ufeffa\r\nb\nc\r\n' });
  expect(await showsMerged(fake)).toBe('shown');
  expect(fake.revert).not.toHaveBeenCalled();
});

test('a clean editor with the text from before the merge reads the disk again', async () => {
  const { fake, state } = doc({});
  expect(await showsMerged(fake)).toBe('shown');
  expect(fake.revert).toHaveBeenCalledTimes(1);
  expect(state.text).toBe(DISK);
});

test('unsaved text is never thrown away: the user is told', async () => {
  const { fake, state } = doc({ dirty: true });
  expect(await showsMerged(fake)).toBe('unsaved');
  expect(fake.revert).not.toHaveBeenCalled();
  expect(state.text).toBe(OLD);

  // Typed while the disk was read: seen after the read, right before the revert.
  const typed = doc({});
  typed.fake.disk.mockImplementationOnce(async () => {
    typed.state.text = `${OLD}typed`;
    typed.state.dirty = true;
    return DISK;
  });
  expect(await showsMerged(typed.fake)).toBe('unsaved');
  expect(typed.fake.revert).not.toHaveBeenCalled();
});

test('text typed on top of the merged text is the work of the user, not unsaved old text', async () => {
  // Typed before the disk is looked at once more.
  const typedAtSecondLook = (d: ReturnType<typeof doc>) => {
    d.fake.disk.mockImplementationOnce(async () => {
      d.fake.disk.mockImplementation(async () => {
        d.state.text = 'resolved\n';
        d.state.dirty = true;
        return DISK;
      });
      return DISK;
    });
    return d.fake;
  };
  // After the revert loaded the merged text, and after the editor read the file again on its own.
  expect(await showsMerged(typedAtSecondLook(doc({})))).toBe('shown');
  expect(await showsMerged(typedAtSecondLook(doc({ active: false, waits: 1 })))).toBe('shown');

  // Typed during the wait after a revert that loaded the merged text: looked at before that wait.
  const reverted = doc({});
  reverted.fake.changed.mockImplementation(async () => {
    reverted.state.text = 'resolved\n';
    reverted.state.dirty = true;
  });
  expect(await showsMerged(reverted.fake)).toBe('shown');
  expect(reverted.fake.changed).not.toHaveBeenCalled();

  // Typed on top of the old text during the wait: still told.
  const old = doc({ active: false });
  old.fake.changed.mockImplementation(async () => {
    old.state.text = `${OLD}typed`;
    old.state.dirty = true;
  });
  expect(await showsMerged(old.fake)).toBe('unsaved');
});

test('the revert goes to the active editor only; another one is waited for', async () => {
  // The revert command takes whatever editor is active.
  const { fake } = doc({ active: false, waits: 1 });
  expect(await showsMerged(fake)).toBe('shown');
  expect(fake.revert).not.toHaveBeenCalled();
  expect(fake.changed).toHaveBeenCalledTimes(1);
});

test('the editor has the focus before the revert: in the list of open editors the command takes the files chosen there', async () => {
  const order: string[] = [];
  const { fake } = doc({});
  fake.focus.mockImplementation(async () => void order.push('focus'));
  const revert = fake.revert.getMockImplementation()!;
  fake.revert.mockImplementation(async () => {
    order.push('revert');
    await revert();
  });
  expect(await showsMerged(fake)).toBe('shown');
  expect(order).toEqual(['focus', 'revert']);

  // No focus, no revert: it could be another file's unsaved text. The editor's own reload is waited for.
  const refused = doc({});
  refused.fake.focus.mockRejectedValue(new Error('x'));
  expect(await showsMerged(refused.fake)).toBe('old-text');
  expect(refused.fake.revert).not.toHaveBeenCalled();
});

test('what changed while the focus moved is looked at before the revert', async () => {
  const typed = doc({});
  typed.fake.focus.mockImplementation(async () => {
    typed.state.text = `${OLD}typed`;
    typed.state.dirty = true;
  });
  expect(await showsMerged(typed.fake)).toBe('unsaved');

  const other = doc({ waits: 1 });
  other.fake.focus.mockImplementation(async () => {
    other.state.active = false;
  });
  expect(await showsMerged(other.fake)).toBe('shown');

  const came = doc({});
  came.fake.focus.mockImplementation(async () => {
    came.state.text = DISK;
  });
  expect(await showsMerged(came.fake)).toBe('shown');
  for (const { fake } of [typed, other, came]) expect(fake.revert).not.toHaveBeenCalled();
});

test('an editor that keeps the old text is told, after a bounded wait', async () => {
  for (const active of [true, false]) {
    const { fake } = doc({ active, reverts: 99 });
    expect(await showsMerged(fake)).toBe('old-text');
    expect(fake.changed.mock.calls.map(([ms]) => ms)).toEqual(MERGE_VIEW_WAITS_MS);
    expect(fake.revert.mock.calls.length).toBe(active ? MERGE_VIEW_WAITS_MS.length : 0);
  }
  expect(MERGE_VIEW_WAITS_MS.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(2_000);
  // A revert the editor refuses is no more than one that changed nothing.
  const { fake } = doc({ waits: 2 });
  fake.revert.mockRejectedValue(new Error('x'));
  expect(await showsMerged(fake)).toBe('shown');
});

test('a file that is not open, or not readable, has nothing to say', async () => {
  for (const o of [{ text: undefined }, { disk: undefined }]) {
    const { fake } = doc(o);
    expect(await showsMerged(fake)).toBe('shown');
    expect(fake.revert).not.toHaveBeenCalled();
  }
});

test('each outcome has its own line, and none when the merge shows', () => {
  expect(mergeViewNotice('shown', 'src/a.ts')).toBeUndefined();
  const lines = [mergeViewNotice('unsaved', 'src/a.ts'), mergeViewNotice('old-text', 'src/a.ts')];
  for (const line of lines) expect(line).toMatch(/^SchrodingerBuild: src\/a\.ts.*[가-힣]/);
  expect(new Set(lines).size).toBe(2);
});
