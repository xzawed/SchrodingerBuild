import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { coreLockedProfile, RLIMIT_CORE, SECCOMP_FILE, sbuildSeccompJson, UPSTREAM } from './seccomp.mjs';

const upstreamBytes = readFileSync(new URL('./seccomp/moby-default.json', import.meta.url));
const upstream = () => JSON.parse(upstreamBytes.toString('utf8'));
const CHANGED = ['setrlimit', 'prlimit64'];

const U64 = (1n << 64n) - 1n;

/**
 * Whether a rule with no cap or kernel condition allows the call. Like libseccomp on a 64-bit architecture, it compares
 * the whole 64-bit argument: the kernel itself reads only the low 32 bits of setrlimit's and prlimit64's resource
 * (Cursor Security Agent, plan PR #201), so a rule written against the full value can be passed with high bits set.
 */
function allows(profile, name, args) {
  return profile.syscalls.some(
    (rule) =>
      rule.action === 'SCMP_ACT_ALLOW' &&
      rule.includes === undefined &&
      rule.excludes === undefined &&
      rule.names.includes(name) &&
      (rule.args ?? []).every((cond) => {
        const arg = BigInt(args[cond.index] ?? 0) & U64;
        const value = BigInt(cond.value);
        if (cond.op === 'SCMP_CMP_EQ') return arg === value;
        if (cond.op === 'SCMP_CMP_NE') return arg !== value;
        if (cond.op === 'SCMP_CMP_MASKED_EQ') return (arg & value) === BigInt(cond.valueTwo);
        throw new Error(`unexpected op ${cond.op}`);
      }),
  );
}

/** The value of RLIMIT_CORE with high bits set: the kernel reads each as 4. */
const HIGH_CORE = [(1n << 32n) | 4n, (1n << 63n) | 4n, 0xffffffff00000004n];

test('the upstream copy is the pinned file', () => {
  assert.equal(createHash('sha256').update(upstreamBytes).digest('hex'), UPSTREAM.sha256);
  assert.equal(SECCOMP_FILE, 'seccomp.json');
  assert.equal(RLIMIT_CORE, 4);
});

test('RLIMIT_CORE cannot be changed', () => {
  const p = coreLockedProfile(upstream());
  assert.equal(allows(p, 'setrlimit', [4]), false);
  assert.equal(allows(p, 'setrlimit', [7]), true);
  assert.equal(allows(p, 'prlimit64', [0, 4, 1]), false);
  assert.equal(allows(p, 'prlimit64', [0, 4, 0]), true, 'reading the limit stays allowed');
  assert.equal(allows(p, 'prlimit64', [123, 4, 1]), false, 'another process');
  assert.equal(allows(p, 'prlimit64', [0, 7, 1]), true);
  assert.equal(allows(p, 'getrlimit', [4]), true);
  assert.equal(allows(p, 'ugetrlimit', [4]), true);
});

test('RLIMIT_CORE with high bits set cannot be changed either', () => {
  const p = coreLockedProfile(upstream());
  for (const v of HIGH_CORE) {
    assert.equal(allows(p, 'setrlimit', [v]), false, `setrlimit ${v.toString(16)}`);
    assert.equal(allows(p, 'prlimit64', [0, v, 1]), false, `prlimit64 ${v.toString(16)}`);
    assert.equal(allows(p, 'prlimit64', [0, v, 0]), true, 'reading stays allowed');
  }
  // Grok review: the read rule compares the whole pointer, as the kernel does; a non-zero pointer is a write.
  assert.equal(allows(p, 'prlimit64', [0, 4, 1n << 32n]), false, 'a pointer whose low 32 bits are 0');
});

test('every other resource can still be changed', () => {
  const p = coreLockedProfile(upstream());
  for (let r = 0n; r < 64n; r += 1n) {
    if (r === 4n) continue;
    assert.equal(allows(p, 'setrlimit', [r]), true, `setrlimit ${r}`);
    assert.equal(allows(p, 'prlimit64', [0, r, 1]), true, `prlimit64 ${r}`);
  }
  assert.equal(allows(p, 'setrlimit', [(1n << 32n) | 7n]), true, 'the kernel reads it as 7');
  assert.equal(allows(p, 'setrlimit', [0xffffffffn]), true);
});

// Spike: a rule with two conditions on the same argument (high 32 bits zero, and != 4) allowed every call.
test('each added rule has one argument condition', () => {
  const added = coreLockedProfile(upstream()).syscalls.filter((rule) => rule.names.some((n) => CHANGED.includes(n)));
  assert.equal(added.length, 65);
  for (const rule of added) {
    assert.equal(rule.names.length, 1);
    assert.equal(rule.action, 'SCMP_ACT_ALLOW');
    assert.equal(rule.args.length, 1);
    assert.ok(rule.args[0].value <= 2 ** 31, 'a JSON number holds it exactly');
  }
});

test('nothing else differs from the upstream profile', () => {
  const before = upstream();
  const after = coreLockedProfile(upstream());
  for (const key of ['defaultAction', 'defaultErrnoRet', 'archMap']) assert.deepEqual(after[key], before[key]);
  const added = after.syscalls.filter((rule) => rule.args !== undefined && rule.names.length === 1 && CHANGED.includes(rule.names[0]));
  assert.equal(added.length, 65);
  const rest = after.syscalls.filter((rule) => !added.includes(rule));
  const expected = before.syscalls.map((rule) =>
    rule.names.some((n) => CHANGED.includes(n)) ? { ...rule, names: rule.names.filter((n) => !CHANGED.includes(n)) } : rule,
  );
  assert.deepEqual(rest, expected);
  assert.equal(allows(after, 'read', []), true);
});

test('an upstream that changed shape is refused', () => {
  const twice = upstream();
  twice.syscalls.push({ names: ['setrlimit'], action: 'SCMP_ACT_ALLOW', args: [] });
  assert.throws(() => coreLockedProfile(twice), /seccomp upstream changed/);

  const missing = upstream();
  for (const rule of missing.syscalls) rule.names = rule.names.filter((n) => n !== 'prlimit64');
  assert.throws(() => coreLockedProfile(missing), /seccomp upstream changed/);

  const open = upstream();
  open.defaultAction = 'SCMP_ACT_ALLOW';
  assert.throws(() => coreLockedProfile(open), /seccomp upstream changed/);

  const conditional = upstream();
  const rule = conditional.syscalls.find((r) => r.names.includes('setrlimit'));
  rule.includes = { caps: ['CAP_SYS_RESOURCE'] };
  assert.throws(() => coreLockedProfile(conditional), /seccomp upstream changed/);
});

test('the input is not modified', () => {
  const input = upstream();
  const text = JSON.stringify(input);
  coreLockedProfile(input);
  assert.equal(JSON.stringify(input), text);
});

test('the output is stable', () => {
  const a = sbuildSeccompJson();
  assert.equal(sbuildSeccompJson(), a);
  assert.ok(a.endsWith('\n'));
  assert.deepEqual(JSON.parse(a), coreLockedProfile(upstream()));
});
