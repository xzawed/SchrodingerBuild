#!/usr/bin/env node
// M15: arm64 on an x64 PC, without a device (design docs/superpowers/specs/2026-12-26-m15-linux-arm64-design.md 5.3).
// Two kinds of emulation. `images` builds and checks the dev images command by command (E1): the kernel stays x64.
// `up` and `run` use a whole machine in a container (QEMU, software emulation), whose kernel is arm64 too, for
// E5–E9 (m15.mjs). What either measures is emulated, and every report has to say so.
//
//   node scripts/e2e/arm64vm.mjs images [language…]   sbuild-e2e-m15-<language>:arm64, all languages by default
//   node scripts/e2e/arm64vm.mjs up                   the machine with HEAD and the images of MACHINE_LANGS (an hour)
//   node scripts/e2e/arm64vm.mjs run <case…>          m15.mjs run --built <case…> in it
//   node scripts/e2e/arm64vm.mjs down                 the machine, its disk and its image
//
//   SBUILD_BUILD_PROXY   HTTP proxy for builds and for the machine's Docker, where containers cannot resolve names
//
// It never touches the product's image tags on this PC: inside the machine they are another Docker's.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TOOL_CHECKS } from '../../images/image-checks.mjs';
import { LANGS } from '../lib/languages.mjs';
import { sbuildSeccompJson } from '../lib/seccomp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HERE = join(ROOT, 'scripts', 'e2e', 'arm64vm');
const WORK = join(tmpdir(), 'sbuild-e2e', 'arm64vm');
const NAME = 'sbuild-arm64vm';
const PROJECT = 'project=SchrodingerBuild';
const PLATFORM = ['--platform', 'linux/arm64'];
/** Ubuntu's cloud image boots in six minutes with nothing to do, in fifteen the first time. */
const BOOT_LIMIT_MS = 40 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const image = (lang) => `sbuild-e2e-m15-${lang}:arm64`;

/** The spike's finding: one language takes more than 20 minutes in the machine. The others are the runner's. */
export const MACHINE_LANGS = ['go', 'python', 'rust', 'cpp'];

const UBUNTU = 'https://cloud-images.ubuntu.com/releases/noble/release-20261213';
/** Everything the machine is made of. Hashes from each publisher's list, but for Docker's, which has none. */
export const PINS = {
  'base.img': { url: `${UBUNTU}/ubuntu-24.04-server-cloudimg-arm64.img`, sha256: 'ea34206e23c020547e9545654f3ac9369bfd6e02b5d29e0686b143a14cbe73a7' },
  vmlinuz: { url: `${UBUNTU}/unpacked/ubuntu-24.04-server-cloudimg-arm64-vmlinuz-generic`, sha256: '73d8d133e8992c398b0295ee4f2398f589a746e4ec6afad5407ae5b8e556865c' },
  initrd: { url: `${UBUNTU}/unpacked/ubuntu-24.04-server-cloudimg-arm64-initrd-generic`, sha256: '84fb1ec7cdb3653f96a0dca89f243639df4f55dd2885e9985627023a93a8f4f1' },
  'docker.tgz': { url: 'https://download.docker.com/linux/static/stable/aarch64/docker-29.10.2.tgz', sha256: '99b00c61e432feedd1c723fb95c9d8b639e7d46948d527346764f467611d205f' },
  'docker-buildx': { url: 'https://github.com/docker/buildx/releases/download/v0.39.1/buildx-v0.39.1.linux-arm64', sha256: '05c88e0f9152825e609a1cdb391faf14d5f94d23d071eaecb87bae69d98da8b8' },
  'node.tar.xz': { url: 'https://nodejs.org/dist/v22.21.1/node-v22.21.1-linux-arm64.tar.xz', sha256: 'e660365729b434af422bcd2e8e14228637ecf24a1de2cd7c916ad48f2a0521e1' },
};

const fileSha256 = (path) =>
  new Promise((done, failed) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', (chunk) => hash.update(chunk)).on('error', failed).on('end', () => done(hash.digest('hex')));
  });

/** The path of a pinned file in `dir`: the one there when its hash is right, else downloaded. Other bytes never stay. */
export async function pinnedFile(dir, name, pin, get = fetch) {
  const path = join(dir, name);
  if (existsSync(path) && (await fileSha256(path)) === pin.sha256) return path;
  await rm(path, { force: true });
  const response = await get(pin.url);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const part = `${path}.part`;
  try {
    await writeFile(part, response.body);
    if ((await fileSha256(part)) !== pin.sha256) throw new Error(`${name}: SHA-256 is not the pinned one`);
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
  return path;
}

/** The languages of a command line, all when it names none. */
export function languagesOf(names, all) {
  for (const name of names) if (!all.includes(name)) throw new TypeError(`languages: ${all.join(' ')}`);
  return names.length === 0 ? [...all] : names;
}

export const proxyBuildArgs = (proxy) => (proxy ? ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].flatMap((name) => ['--build-arg', `${name}=${proxy}`]) : []);

/** The environment of a run in the machine. The docker client fetches a registry's token itself, so it needs the proxy too. */
export const machineEnv = (proxy) => (proxy ? [`SBUILD_BUILD_PROXY=${proxy}`, `HTTP_PROXY=${proxy}`, `HTTPS_PROXY=${proxy}`, 'NO_PROXY=localhost,127.0.0.1'] : []);

// ---- docker ---------------------------------------------------------------------------------------

const proxy = process.env.SBUILD_BUILD_PROXY;
// Git Bash would turn container paths into Windows ones.
const env = { ...process.env, MSYS_NO_PATHCONV: '1' };
const say = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);

function docker(args, input) {
  const r = spawnSync('docker', args, { encoding: 'utf8', input, env, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

/** Runs docker beside others. Its output is shown only when it fails, or as it comes with `show`. */
function dockerAsync(args, { input, show = false } = {}) {
  return new Promise((done, failed) => {
    const child = spawn('docker', args, { env, stdio: [input === undefined ? 'ignore' : 'pipe', show ? 'inherit' : 'pipe', show ? 'inherit' : 'pipe'] });
    let text = '';
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => (text = (text + chunk).slice(-4000)));
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    child.on('error', failed);
    child.on('close', (code) => done({ code, tail: text.trim() }));
  });
}

async function must(what, result) {
  const r = await result;
  if (r.code !== 0) throw new Error(`${what} exited ${r.code}\n${r.tail ?? r.err}`);
  return r;
}

const exists = (kind, name) => docker([kind, 'inspect', name]).code === 0;

/** Whether a container, volume or image of that name is there without this project's label: neither replaced nor removed. */
export function foreign(run, kind, name) {
  const r = run([kind, 'inspect', '--format', kind === 'volume' ? '{{index .Labels "project"}}' : '{{index .Config.Labels "project"}}', name]);
  return r.code === 0 && r.out !== 'SchrodingerBuild';
}

function mustBeOurs(kind, name) {
  if (foreign(docker, kind, name)) throw new Error(`the ${kind} ${name} has not this project's label: not touched`);
}

// ---- E1 -------------------------------------------------------------------------------------------

async function testImage(lang, profile) {
  const t0 = Date.now();
  const name = `sbuild-e2e-m15-e1-${lang}`;
  const images = join(ROOT, 'images');
  await must(`the build of ${lang}`, dockerAsync(['build', ...PLATFORM, ...proxyBuildArgs(proxy), '--label', PROJECT, '-t', image(lang), '-f', join(images, `dev-${lang}`, 'Dockerfile'), images]));
  const built = Math.round((Date.now() - t0) / 1000);
  const arch = docker(['image', 'inspect', '--format', '{{.Architecture}}', image(lang)]).out;
  const flags = JSON.parse(await readFile(join(ROOT, 'packages', 'ext-ui', 'src', 'run-flags.json'), 'utf8'));
  mustBeOurs('container', name);
  docker(['rm', '-f', name]);
  await must(`the container of ${lang}`, dockerAsync(['run', '-d', ...PLATFORM, ...flags, '--security-opt', `seccomp=${profile}`, '--name', name, '--label', PROJECT, '--user', '0:0', '--entrypoint', '/usr/bin/tini', image(lang), '--', 'sleep', '3600']));
  try {
    const machine = docker(['exec', name, 'uname', '-m']).out;
    const failed = TOOL_CHECKS[lang].filter(([args, expect]) => {
      const r = docker(['exec', name, ...args]);
      return r.code !== 0 || !expect.test(`${r.out}\n${r.err}`.trim());
    });
    const ok = arch === 'arm64' && machine === 'aarch64' && failed.length === 0;
    return { ok, line: `E1-${lang}: ${ok ? 'PASS' : 'FAIL'} image ${arch}, container ${machine}, tools ${TOOL_CHECKS[lang].length - failed.length}/${TOOL_CHECKS[lang].length}${failed.map(([args]) => `, ${args.join(' ')}`).join('')} (built in ${built}s)` };
  } finally {
    docker(['rm', '-f', name]);
  }
}

async function images(langs) {
  const profile = join(WORK, 'seccomp.json');
  await writeFile(profile, sbuildSeccompJson());
  const left = [...langs];
  let failed = false;
  // Two at a time: a build under emulation takes all of a core for each of its jobs.
  const worker = async () => {
    for (let lang = left.shift(); lang !== undefined; lang = left.shift()) {
      const { ok, line } = await testImage(lang, profile).catch((err) => ({ ok: false, line: `E1-${lang}: FAIL ${err.message}` }));
      failed ||= !ok;
      say(line);
    }
  };
  await Promise.all([worker(), worker()]);
  return failed ? 1 : 0;
}

// ---- the machine ----------------------------------------------------------------------------------

const SSH = ['ssh', '-p', '2222', '-i', '/vm/key', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=60', '-o', 'ServerAliveCountMax=30', 'sbuild@127.0.0.1'];
const inMachine = (command, options) => dockerAsync(['exec', '-i', NAME, ...SSH, command], options);
const quoted = (arg) => `'${arg.replaceAll("'", `'\\''`)}'`;

/** The repository at HEAD as a tar, byte for byte: `git archive` converts line ends where core.autocrlf is set. */
export function archiveOfHead(paths) {
  const r = spawnSync('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar', 'HEAD', ...paths], { cwd: ROOT, maxBuffer: 1024 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git archive exited ${r.status}`);
  return r.stdout;
}

async function up() {
  for (const kind of ['container', 'volume']) if (exists(kind, NAME)) throw new Error(`there is a ${kind} ${NAME} already: run down first`);
  mustBeOurs('image', NAME);
  for (const lang of MACHINE_LANGS) if (docker(['image', 'inspect', '--format', '{{.Architecture}}', image(lang)]).out !== 'arm64') throw new Error(`no arm64 image of ${lang}: run images first`);
  const files = join(WORK, 'files');
  const input = join(WORK, 'in');
  await rm(input, { recursive: true, force: true });
  await mkdir(files, { recursive: true });
  await mkdir(input, { recursive: true });
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const archive = archiveOfHead([]);
  say(`HEAD is ${head}`);
  const built = await Promise.allSettled([
    ...Object.entries(PINS).map(([name, pin]) => pinnedFile(files, name, pin)),
    must('the build of the emulator', dockerAsync(['build', ...proxyBuildArgs(proxy), '--label', PROJECT, '-t', NAME, HERE])),
    must('the build of the payload', dockerAsync(['build', ...proxyBuildArgs(proxy), '-f', 'scripts/e2e/arm64vm/payload.Dockerfile', '--output', `type=tar,dest=${join(input, 'payload.tar')}`, '-'], { input: archive })),
    must('docker save', dockerAsync(['save', ...PLATFORM, '-o', join(input, 'images.tar'), ...MACHINE_LANGS.map(image)])),
  ]);
  const bad = built.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  say('downloads, emulator, payload and images are ready');
  await must('docker volume create', dockerAsync(['volume', 'create', '--label', PROJECT, NAME]));
  await must('docker run', dockerAsync(['run', '-d', '--name', NAME, '--label', PROJECT, '--cpus', '6', '--memory', '9g', '-v', `${NAME}:/vm`, '-v', `${files}:/files:ro`, '-v', `${input}:/in:ro`, NAME]));
  const t0 = Date.now();
  while ((await inMachine('true')).code !== 0) {
    if (docker(['container', 'inspect', '--format', '{{.State.Running}}', NAME]).out !== 'true') throw new Error(`the machine ended\n${docker(['logs', '--tail', '20', NAME]).err}`);
    if (Date.now() - t0 > BOOT_LIMIT_MS) throw new Error('the machine did not answer in time');
    await sleep(10_000);
  }
  say(`the machine answers after ${Math.round((Date.now() - t0) / 1000)}s`);
  const script = (await readFile(join(HERE, 'provision.sh'), 'utf8')).replaceAll('\r\n', '\n');
  await must('the setup in the machine', inMachine(`sudo bash -s -- ${[proxy ?? '', ...MACHINE_LANGS].map(quoted).join(' ')}`, { input: script, show: true }));
  say(`ready after ${Math.round((Date.now() - t0) / 1000)}s`);
  return 0;
}

async function run(cases) {
  if (cases.length === 0) throw new TypeError('run <case…>: see m15.mjs');
  const r = await inMachine(`cd /root/repo 2>/dev/null; sudo env ${[...machineEnv(proxy), 'node'].map(quoted).join(' ')} /root/repo/scripts/e2e/m15.mjs run --built ${cases.map(quoted).join(' ')}`, { show: true });
  return r.code ?? 1;
}

async function down() {
  for (const [kind, remove] of [['container', ['rm', '-f']], ['volume', ['volume', 'rm']], ['image', ['image', 'rm']]]) {
    if (!exists(kind, NAME)) continue;
    mustBeOurs(kind, NAME);
    await must(`removing the ${kind}`, dockerAsync([...remove, NAME]));
    say(`removed the ${kind} ${NAME}`);
  }
  // The downloads stay: they are checked before each use.
  await rm(join(WORK, 'in'), { recursive: true, force: true });
  return 0;
}

/** `up`, and a word about the machine when it fails after the start: it stays, to look into, with its memory. */
async function upOrTell() {
  const before = exists('container', NAME);
  try {
    return await up();
  } catch (err) {
    if (!before && exists('container', NAME)) err.message += `\nthe container ${NAME} is still there; down removes it`;
    throw err;
  }
}

const COMMANDS = { images: (args) => images(languagesOf(args, LANGS)), up: upOrTell, run, down };

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(COMMANDS, command ?? '')) throw new TypeError('usage: arm64vm.mjs images [language…] | up | run <case…> | down');
    await mkdir(WORK, { recursive: true });
    process.exitCode = await COMMANDS[command](args);
  } catch (err) {
    console.error(`arm64vm: ${err.message}`);
    process.exitCode = 2;
  }
}
