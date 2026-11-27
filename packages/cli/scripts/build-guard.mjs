// Builds the sbuild-guard binaries that the CLI mounts into build and app containers (M3-A design 5.9).
// Needs Go on PATH. Root `pnpm build` does not run this, so a machine without Go can still build the rest.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cliRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const guardDir = join(cliRoot, 'guard');
const outDir = join(cliRoot, 'dist', 'guard');
mkdirSync(outDir, { recursive: true });

for (const arch of ['amd64', 'arm64']) {
  const out = join(outDir, `sbuild-guard-linux-${arch}`);
  execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', out, '.'], {
    cwd: guardDir,
    stdio: 'inherit',
    env: { ...process.env, GOOS: 'linux', GOARCH: arch, CGO_ENABLED: '0' },
  });
  chmodSync(out, 0o755);
  console.log(`built ${out}`);
}
