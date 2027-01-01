// Repository files that no other test reads: what git must never pick up, and where the development database listens.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The root has no YAML parser; @sbuild/ext-protocol depends on `yaml`.
const { parse } = createRequire(new URL('../packages/ext-protocol/package.json', import.meta.url))('yaml');

/** `git check-ignore` by the rules alone: `--no-index`, so a tracked file is judged by the patterns too. */
function ignored(path) {
  const run = spawnSync('git', ['check-ignore', '-q', '--no-index', '--', path], { cwd: ROOT });
  assert.ok(run.status === 0 || run.status === 1, `git check-ignore exited ${run.status}`);
  return run.status === 0;
}

test('every .env file is ignored, in any folder, except the example', () => {
  for (const path of ['.env', '.env.local', '.env.production', 'packages/server/.env', 'packages/server/.env.local', 'secrets/root_key']) {
    assert.equal(ignored(path), true, path);
  }
  assert.equal(ignored('.env.example'), false);
});

test('the compose files publish ports on loopback only', () => {
  for (const name of ['docker-compose.dev.yml', 'docker-compose.yml']) {
    const { services } = parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));
    const ports = Object.values(services).flatMap((service) => service.ports ?? []);
    assert.ok(ports.length > 0, name);
    for (const port of ports) assert.match(String(port), /^127\.0\.0\.1:/, `${name}: ${port}`);
  }
});

test('the deployment keeps bounded container logs and gives the server time to stop', () => {
  const { services } = parse(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.logging?.driver, 'json-file', name);
    assert.match(service.logging.options['max-size'], /^\d+m$/, name);
    assert.match(service.logging.options['max-file'], /^\d+$/, name);
  }
  // Longer than the slowest mail send (a connection, a greeting and a socket timeout), which a stop waits for.
  assert.equal(services.server.stop_grace_period, '60s');
});

// The server drops a connection whose statement took too long. Without this setting PostgreSQL does not look at the
// connection while the statement waits for a lock, so the dropped ones would add up. The overlay replaces `command`.
test('PostgreSQL notices within seconds that the server dropped a connection', () => {
  for (const name of ['docker-compose.yml', 'scripts/e2e/compose.hostnet.yml']) {
    // The overlay has Compose's own tags, which the parser only warns about.
    const { services } = parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'), { logLevel: 'error' });
    assert.match(services.postgres.command ?? '', /^postgres .*-c client_connection_check_interval=10s\b/, name);
  }
});

test('every manifest that names a license names the one in LICENSE', () => {
  const manifests = spawnSync('git', ['ls-files', '-z', '--', 'package.json', '*/package.json'], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\0').filter((path) => path !== '');
  const named = manifests.map((path) => [path, JSON.parse(readFileSync(resolve(ROOT, path), 'utf8')).license]).filter(([, license]) => license !== undefined);
  assert.ok(named.length > 10);
  for (const [path, license] of named) assert.equal(license, 'Apache-2.0', path);
});

// Vitest does not check types, so a test folder missing here is never type-checked.
test("every package's typecheck covers its tests", () => {
  const configs = spawnSync('git', ['ls-files', '-z', '--', 'packages/*/tsconfig.json'], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\0').filter((path) => path !== '');
  assert.ok(configs.length > 0);
  for (const path of configs) assert.deepEqual(JSON.parse(readFileSync(resolve(ROOT, path), 'utf8')).include, ['src', 'test'], path);
});
