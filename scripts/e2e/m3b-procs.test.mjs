import assert from 'node:assert/strict';
import { test } from 'node:test';
import { processRoots } from './m3b-procs.mjs';

test('the root is the process whose parent is not in the list', () => {
  const list = [
    { pid: 10, ppid: 1, startedMs: 100 },
    { pid: 11, ppid: 10, startedMs: 101 },
    { pid: 12, ppid: 11, startedMs: 102 },
  ];
  assert.deepEqual(processRoots(list).map((x) => x.pid), [10]);
});

test('a parent PID that a later child got again does not hide the root', () => {
  // Measured 2026-12-27: the launcher (98932) ended, and a renderer of the same editor got its PID 105 s later.
  const list = [
    { pid: 110712, ppid: 98932, startedMs: 0 },
    { pid: 14724, ppid: 110712, startedMs: 103_000 },
    { pid: 98932, ppid: 110712, startedMs: 105_000 },
  ];
  assert.deepEqual(processRoots(list).map((x) => x.pid), [110712]);
});

test('a process without a start time still counts as a parent', () => {
  const list = [
    { pid: 10, ppid: 1, startedMs: 0 },
    { pid: 11, ppid: 10, startedMs: 100 },
  ];
  assert.deepEqual(processRoots(list).map((x) => x.pid), [10]);
});

test('two editors have two roots', () => {
  const list = [
    { pid: 10, ppid: 1, startedMs: 100 },
    { pid: 11, ppid: 10, startedMs: 100 },
    { pid: 20, ppid: 2, startedMs: 200 },
  ];
  assert.deepEqual(processRoots(list).map((x) => x.pid), [10, 20]);
});
