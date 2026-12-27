#!/usr/bin/env node
// Builds the dev images the extension builds, then writes one docker save archive each.
// Tag and build match imageTag and buildDevImage: sbuild-dev-<lang>:<sbuild-ui version>,
// `docker build -t <tag> -f images/dev-<lang>/Dockerfile images`.
// An offline machine loads the archives. The extension does not rebuild a tag that already exists.
//
//   node scripts/pack-dev-images.mjs <output-directory>
//
// The output directory must be outside this repository. The script prints tags and archive names.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LANGS } from './lib/languages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Same as images/test-images.mjs: SBUILD_BUILD_PROXY reaches RUN steps through Docker's predefined proxy build args,
// which are not stored in the image.
const proxy = process.env.SBUILD_BUILD_PROXY;
const proxyArgs = proxy ? ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'].flatMap((name) => ['--build-arg', `${name}=${proxy}`]) : [];

function fail(message) {
  console.error(`pack-dev-images: ${message}`);
  process.exit(1);
}

function docker(args, { capture = false } = {}) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (result.error) fail('docker is not available');
  if (result.status !== 0) fail(`docker ${args[0]} failed`);
  return capture ? result.stdout.trim() : '';
}

const outArg = process.argv[2];
if (process.argv.length !== 3 || outArg === undefined || outArg.startsWith('-')) {
  fail('usage: node scripts/pack-dev-images.mjs <output-directory>');
}
const outDir = resolve(outArg);
const rel = relative(root, outDir);
// `..name` is a name, not a step up.
if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) fail('output directory must be outside the repository');

const version = JSON.parse(readFileSync(join(root, 'packages/ext-ui/package.json'), 'utf8')).version;
if (typeof version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) fail('sbuild-ui version is not x.y.z');

mkdirSync(outDir, { recursive: true });
const images = join(root, 'images');

for (const lang of LANGS) {
  const tag = `sbuild-dev-${lang}:${version}`;
  docker(['build', ...proxyArgs, '-t', tag, '-f', join(images, `dev-${lang}`, 'Dockerfile'), images]);
  const devLabel = docker(['image', 'inspect', '--format', '{{index .Config.Labels "io.sbuild.dev-image"}}', tag], { capture: true });
  const langLabel = docker(['image', 'inspect', '--format', '{{index .Config.Labels "io.sbuild.lang"}}', tag], { capture: true });
  if (devLabel !== '1' || langLabel !== lang) fail(`${tag} is missing the dev image label`);
  const archive = join(outDir, `sbuild-dev-${lang}-${version}.tar`);
  docker(['save', '-o', archive, tag]);
  if (statSync(archive).size < 1) fail(`${basename(archive)} is empty`);
  console.log(`pack-dev-images: ${tag} ${basename(archive)}`);
}
