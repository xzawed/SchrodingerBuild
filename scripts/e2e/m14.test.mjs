// The pure parts of the M14 harness and its workflow: node --test scripts/e2e/m14.test.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CASES, encryptedUnit, goneAfter, guideUnit, hitNote, parseShow, resultLine, SECRET_ROUTES } from './m14.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8').replaceAll('\r\n', '\n');

test('the unit is the one of the guide, with only the server changed', () => {
  const guide = read('docs', 'operations', 'deploy-run.md');
  const unit = guideUnit(guide, 'http://127.0.0.1:8080');
  // Design 5.7: what the spike settled.
  for (const line of [
    'StartLimitIntervalSec=0',
    'ExecStart=/usr/local/bin/sbuild run /srv/app/app.sbx --server http://127.0.0.1:8080 --credential-file ${CREDENTIALS_DIRECTORY}/sbuild',
    'User=sbuild',
    'LoadCredential=sbuild:/etc/sbuild/app.credential',
    'Restart=on-failure',
    'RestartSec=30',
    'RestartPreventExitStatus=2 3',
    'SuccessExitStatus=130',
    'KillMode=mixed',
    'TimeoutStopSec=60',
  ]) {
    assert.ok(unit.split('\n').includes(line), line);
  }
  assert.ok(unit.startsWith('[Unit]\n'));
  assert.ok(!unit.includes('keys.example.com'));
  // The guide's step 2: the plain line is replaced, not kept.
  const encrypted = encryptedUnit(unit, guide).split('\n');
  assert.ok(encrypted.includes('LoadCredentialEncrypted=sbuild:/etc/sbuild/app.credential.enc'));
  assert.ok(!encrypted.some((l) => l.startsWith('LoadCredential=')));
  assert.throws(() => guideUnit('no unit here', 'http://127.0.0.1:8080'));
  assert.throws(() => guideUnit('```ini\n[Unit]\n```\n', 'http://127.0.0.1:8080'));
});

test('goneAfter is the time from the trigger to the first look from which nothing came back', () => {
  const row = (t, containers, volumes, answers = false) => ({ t, containers, volumes, answers });
  assert.equal(goneAfter([row(1000, 1, 1, true), row(1500, 0, 1), row(2000, 0, 0), row(2500, 0, 0)], 900), 1100);
  // A container that came back is not gone.
  assert.equal(goneAfter([row(1000, 0, 0), row(1500, 1, 1), row(2000, 0, 0)], 900), 1100);
  assert.equal(goneAfter([row(1000, 0, 0), row(1500, 1, 1)], 900), undefined);
  assert.equal(goneAfter([row(1000, 0, 0, true)], 900), undefined);
  assert.equal(goneAfter([], 900), undefined);
});

test('a search is reported by place and count, never by what was searched', () => {
  assert.equal(hitNote([{ place: 'journal', hits: 0 }, { place: 'docker inspect', hits: 2 }]), 'journal 0, docker inspect 2');
  assert.throws(() => hitNote([{ place: 'journal', hits: 0, text: 'sbdc_x' }]));
  assert.throws(() => hitNote([{ place: 'journal', hits: 'sbdc_x' }]));
});

test('a result line has an id, pass, ms and note only, and refuses a secret', () => {
  const at = new Date('2026-12-26T00:00:00Z');
  assert.equal(resultLine({ id: 'C2', pass: true, ms: 12, note: 'exit 3' }, at), '{"at":"2026-12-26T00:00:00.000Z","id":"C2","pass":true,"ms":12,"note":"exit 3"}\n');
  assert.throws(() => resultLine({ id: 'C2', pass: true, path: '/x' }));
  assert.throws(() => resultLine({ id: 'C2', pass: 'yes' }));
  assert.throws(() => resultLine({ id: 'C2', pass: true, note: `sbdc_${'a'.repeat(43)}` }));
});

test('parseShow reads systemctl show', () => {
  assert.deepEqual(parseShow('ActiveState=failed\nExecMainStatus=3\nNRestarts=0\nResult=exit-code\n'), {
    ActiveState: 'failed',
    ExecMainStatus: '3',
    NRestarts: '0',
    Result: 'exit-code',
  });
});

test('C7 tries the secret on every route of the server that takes a token', () => {
  const dir = ['packages', 'server', 'src', 'http', 'routes'];
  const routes = [];
  for (const file of readdirSync(join(ROOT, ...dir))) {
    for (const m of read(...dir, file).matchAll(/\b(?:app|scope)\.(get|post|put|patch|delete)\(\s*['`]([^'`]+)['`]/g)) routes.push(`${m[1].toUpperCase()} ${m[2]}`);
  }
  assert.ok(routes.length > 30, String(routes.length));
  // Its own two, the login, which takes a password, and the mailed links, whose token is in the path.
  const own = ['POST /deploy-credentials/current/redeem', 'GET /deploy-credentials/current', 'POST /auth/login'];
  const wanted = routes.flatMap((r) => (r.includes('${kind}') ? [r.replace('${kind}', 'totp'), r.replace('${kind}', 'password')] : [r])).filter((r) => !own.includes(r) && !r.includes(' /links/:token'));
  assert.deepEqual([...SECRET_ROUTES].sort(), wanted.sort());
});

test('the workflow runs only when asked, reads only, uses no secret, and runs every case but C8', () => {
  const text = read('.github', 'workflows', 'm14-e2e.yml');
  assert.match(text, /^on:\n {2}workflow_dispatch:\n(?! {2}\S)/m);
  assert.match(text, /^permissions:\n {2}contents: read\n(?! {2}\S)/m);
  assert.ok(!text.includes('secrets.'));
  assert.match(text, /timeout-minutes: 20/);
  const run = [...text.matchAll(/cases: (C[0-9 C]*)$/gm)].flatMap((m) => m[1].split(' '));
  // C8 is Windows.
  assert.deepEqual([...new Set(run)].sort(), CASES.filter((c) => c !== 'C8'));
});
