// The pure parts of the M12 harness: node --test scripts/e2e/m12.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FILTER_CASES, PARTIAL_DIR, REPORTS_DIR, resultLine, savedLine, scanSkips, SECOND_PRESS } from './m12.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('the reports folder names are exactly <UTC>-<8 hex>.reports and .reports.partial', () => {
  assert.ok(REPORTS_DIR.test('20261217T143000Z-0123abcd.reports'));
  assert.ok(PARTIAL_DIR.test('20261217T143000Z-0123abcd.reports.partial'));
  for (const name of ['20261217T143000Z-0123abcd.reports.partial', '20261217T143000Z-0123ABCD.reports', '20261217T143000Z-0123abcd.reports.x', 'x20261217T143000Z-0123abcd.reports', '20261217T143000Z-0123abcd.sbx']) {
    assert.equal(REPORTS_DIR.test(name), false, name);
  }
  assert.equal(PARTIAL_DIR.test('20261217T143000Z-0123abcd.reports'), false);
});

test('savedLine reads the folder and the counts sbuild test prints, also with CRLF', () => {
  const out = 'tick\r\n리포트: C:\\out\\20261217T143000Z-0123abcd.reports (파일 3개, 1024바이트)\r\n';
  assert.deepEqual(savedLine(out), { path: 'C:\\out\\20261217T143000Z-0123abcd.reports', files: 3, bytes: 1024 });
  assert.equal(savedLine('리포트를 꺼내지 못했습니다\n'), undefined);
});

test('a result line has an id, pass and note only, as JSON on one line', () => {
  const line = resultLine({ id: 'go.T1', pass: true, note: 'exit 0' }, new Date('2026-12-17T00:00:00Z'));
  assert.equal(line, '{"at":"2026-12-17T00:00:00.000Z","id":"go.T1","pass":true,"note":"exit 0"}\n');
  assert.throws(() => resultLine({ id: 'x', path: 'C:\\clone\\a.txt' }));
  assert.throws(() => resultLine({ id: 'x', pass: 'yes' }));
  assert.throws(() => resultLine({ pass: true }));
});

test('the scan leaves out the committed reports folders and nothing else', () => {
  const names = ['20261217T143000Z-0123abcd.reports', '20261217T143000Z-0123abce.reports.partial', '20261217T143000Z-0123abcd.sbx', 'notes'];
  assert.deepEqual(scanSkips(join('C:', 'out'), names), [join('C:', 'out', '20261217T143000Z-0123abcd.reports')]);
});

test('the second-press text is in the CLI once, and not in the first press line', () => {
  const job = readFileSync(join(ROOT, 'packages', 'cli', 'src', 'job.ts'), 'utf8');
  const lines = job.split('\n').filter((l) => l.includes('바로 끝냅니다'));
  assert.equal(lines.filter((l) => l.includes(SECOND_PRESS)).length, 1);
  assert.ok(lines.some((l) => l.includes('한 번 더 누르면') && !l.includes(SECOND_PRESS)));
});

test('every filter case expects a text the CLI has', () => {
  const messages = readFileSync(join(ROOT, 'packages', 'cli', 'src', 'messages.ts'), 'utf8');
  for (const [target, text] of Object.entries(FILTER_CASES)) {
    assert.ok(messages.includes(text.replace(/: reports\[\d+\]$/, '')), target);
  }
  const fixtures = readFileSync(join(ROOT, 'scripts', 'e2e', 'fixtures', 'm12-filters', 'targets.yml'), 'utf8');
  for (const target of Object.keys(FILTER_CASES)) assert.match(fixtures, new RegExp(`^  ${target}:$`, 'm'), target);
});
