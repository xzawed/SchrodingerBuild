// The container's watch (images/common/sbuild-watch), run as it is but for its folders and its pause.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const WATCH = join(dirname(fileURLToPath(import.meta.url)), 'common', 'sbuild-watch');
const TRIALS = 200;

/** `text` with every `from` replaced; each must be there, so a changed watch cannot make this test check nothing. */
function adapted(text, pairs) {
  return pairs.reduce((s, [from, to]) => {
    assert.ok(s.includes(from), `the watch has no ${from} any more`);
    return s.replaceAll(from, to);
  }, text);
}

// A channel made between the round's two loops was removed by the second and never told: 1 in 20 here, where nothing
// else of a round takes time, and a rare failure of item 13 of test-images.mjs (M15, E5 on the arm64 runner).
test('a credential channel is told as seen, at whatever moment of a round it appears', { skip: process.platform === 'win32' && 'the watch is a POSIX shell script', timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbuild-watch-test-'));
  try {
    const script = adapted(readFileSync(WATCH, 'utf8').replaceAll('\r\n', '\n'), [
      ['/tmp/vscode-ah-', `${dir}/vscode-ah-`],
      ['/run/sbuild/', `${dir}/`],
      ['/root/.gnupg/', `${dir}/gnupg/`],
      // No process of this machine is looked at or ended.
      ["grep -lz '^VSCODE_ESM_ENTRYPOINT=vs/platform/agentHost' /proc/[0-9]*/environ", 'true'],
      ['sleep 0.2', ':'],
      ['\nset -eu\n', `\nset -eu\ntrap 'echo "$channel" > ${dir}/told; exit 0' TERM\n`],
    ]);
    writeFileSync(join(dir, 'watch.sh'), script);
    writeFileSync(
      join(dir, 'trials.sh'),
      `cd '${dir}'; i=0
while [ $i -lt ${TRIALS} ]; do
  i=$((i + 1)); rm -f told
  sh ./watch.sh 2> /dev/null & p=$!
  sleep 0.0$((i % 40 + 10))
  ln -s /nonexistent vscode-ah-fwd-t
  while [ -L vscode-ah-fwd-t ]; do kill -0 $p || exit 1; done
  kill -TERM $p; wait $p
  cat told
done
`,
    );
    const r = spawnSync('sh', [join(dir, 'trials.sh')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const told = r.stdout.trim().split('\n');
    assert.equal(told.length, TRIALS);
    assert.equal(told.filter((line) => line !== 'seen').length, 0, 'channels removed without a word');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
