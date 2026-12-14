// The seccomp profile every SchrodingerBuild container runs with: Docker's default profile, except that no process
// may change its core dump limit (RLIMIT_CORE).
//
// Why: containers start with `--ulimit core=1`. WSL pipes every core dump in its VM to the host's %TEMP%\wsl-crashes,
// and the kernel drops a piped dump only when the limit is exactly 1; a limit of 0 does not stop it (M5-B2 e2e). Any
// process could lower its own soft limit to 0 without privileges, and its crash dump (plaintext source, debug values,
// keys) then reached the host. docs/operations/plaintext-locations.md "컨테이너 프로세스의 충돌 덤프".
//
// A custom profile replaces Docker's default instead of adding to it, so this starts from a copy of that default:
// seccomp/moby-default.json, byte for byte, from moby/moby tag docker-v29.10.1,
// vendor/github.com/moby/profiles/seccomp/default.json (github.com/moby/profiles/seccomp v0.3.0, Apache-2.0).
// To update it: replace the file with the new engine's default.json, change UPSTREAM to match, then run
// `pnpm images:test` and the e2e measurement again (plan 2026-12-14-core-limit-seccomp.md).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** RLIMIT_CORE on every architecture in the profile's archMap (asm-generic). */
export const RLIMIT_CORE = 4;

/** The generated file's name: resources/seccomp.json in the UI extension, dist/seccomp.json in the CLI. */
export const SECCOMP_FILE = 'seccomp.json';

export const UPSTREAM = {
  tag: 'docker-v29.10.1',
  path: 'vendor/github.com/moby/profiles/seccomp/default.json',
  module: 'github.com/moby/profiles/seccomp v0.3.0',
  sha256: '6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6',
};

const CHANGED = ['setrlimit', 'prlimit64'];

// Separate rules are ORed; a call that matches none of them falls to the profile's defaultAction (SCMP_ACT_ERRNO,
// EPERM). Reading a limit (prlimit64 with no new limit) and every other resource stay allowed.
//
// The kernel reads `resource` as an unsigned int, its low 32 bits, but seccomp compares the whole 64-bit argument: a
// rule "resource != 4" let resource = (1 << 32) | 4 through, and that call lowered the limit (Cursor Security Agent,
// plan PR #201; measured). "The low 32 bits are not 4" is "some bit 0-31 differs from that bit of 4", so there is one
// SCMP_CMP_MASKED_EQ rule per bit. Each rule has a single condition: a measured rule with two conditions on the same
// argument allowed every call. The new limit pointer of prlimit64 is compared whole, as the kernel reads it whole.
const differsInBit = (index) => (bit) => {
  const mask = 2 ** bit;
  return { index, value: mask, valueTwo: RLIMIT_CORE & mask ? 0 : mask, op: 'SCMP_CMP_MASKED_EQ' };
};
const BITS = Array.from({ length: 32 }, (_, bit) => bit);
const CORE_RULES = [
  ...BITS.map(differsInBit(0)).map((cond) => ({ names: ['setrlimit'], action: 'SCMP_ACT_ALLOW', args: [cond] })),
  ...BITS.map(differsInBit(1)).map((cond) => ({ names: ['prlimit64'], action: 'SCMP_ACT_ALLOW', args: [cond] })),
  { names: ['prlimit64'], action: 'SCMP_ACT_ALLOW', args: [{ index: 2, value: 0, op: 'SCMP_CMP_EQ' }] },
];

const changed = (what) => new Error(`seccomp upstream changed: ${what}`);

/**
 * Docker's default profile with the unconditional allow of setrlimit and prlimit64 replaced by CORE_RULES. Throws when
 * the upstream no longer has the shape this relies on, so an update is looked at by a person.
 * @param {any} upstream the parsed default profile; not modified
 * @returns {any}
 */
export function coreLockedProfile(upstream) {
  if (upstream?.defaultAction !== 'SCMP_ACT_ERRNO') throw changed('defaultAction is not SCMP_ACT_ERRNO');
  const profile = structuredClone(upstream);
  const holders = profile.syscalls
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => rule.names.some((name) => CHANGED.includes(name)));
  if (holders.length !== 1) throw changed(`${CHANGED.join('/')} appear in ${holders.length} rules, expected 1`);
  const [{ rule, index }] = holders;
  const plain = rule.action === 'SCMP_ACT_ALLOW' && rule.args === undefined && rule.includes === undefined && rule.excludes === undefined;
  if (!plain) throw changed(`the rule holding ${CHANGED.join('/')} is not an unconditional allow`);
  if (!CHANGED.every((name) => rule.names.includes(name))) throw changed(`not all of ${CHANGED.join('/')} are allowed`);
  rule.names = rule.names.filter((name) => !CHANGED.includes(name));
  profile.syscalls.splice(index + 1, 0, ...structuredClone(CORE_RULES));
  return profile;
}

/** The generated profile as written to disk. Throws when the upstream copy is not the pinned file. */
export function sbuildSeccompJson() {
  const bytes = readFileSync(new URL('./seccomp/moby-default.json', import.meta.url));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== UPSTREAM.sha256) throw new Error(`seccomp upstream copy is not the pinned file (sha256 ${sha256})`);
  return `${JSON.stringify(coreLockedProfile(JSON.parse(bytes.toString('utf8'))), null, 2)}\n`;
}
