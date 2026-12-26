// Copies the workspace extension VSIX, the dev image build contexts and the pinned third-party files into
// resources/ for vsce. No package dependency on sbuild-workspace: the VSIX is taken from its dist folder.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_DIRS } from '../../../scripts/lib/languages.mjs';
import { SECCOMP_FILE, sbuildSeccompJson } from '../../../scripts/lib/seccomp.mjs';
import { pinnedBytes } from './pinned.mjs';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const resources = join(pkg, 'resources');
const vsix = resolve(pkg, '..', 'ext-workspace', 'dist', 'sbuild-workspace.vsix');
const images = resolve(pkg, '..', '..', 'images');

if (!existsSync(vsix)) throw new Error(`missing ${vsix}; run pnpm --filter sbuild-workspace package first`);

rmSync(resources, { recursive: true, force: true });
mkdirSync(join(resources, 'images'), { recursive: true });
copyFileSync(vsix, join(resources, 'sbuild-workspace.vsix'));
// After the rmSync above. The container's seccomp profile (container.ts SECCOMP_RESOURCE); check-vsix-resources.mjs
// checks that the packaged VSIX carries it.
writeFileSync(join(resources, SECCOMP_FILE), sbuildSeccompJson());
for (const dir of IMAGE_DIRS) cpSync(join(images, dir), join(resources, 'images', dir), { recursive: true });
// M3-B design 5.2: rust-analyzer for Cursor, pinned (Cursor's marketplace lags the VS Code engine). Not the ones the
// extension downloads itself (`bundled: false`, C# download design).
const pins = Object.fromEntries(Object.entries(JSON.parse(readFileSync(join(pkg, 'pinned-resources.json'), 'utf8'))).filter(([, pin]) => pin.bundled));
for (const [name, pin] of Object.entries(pins)) {
  writeFileSync(join(resources, name), await pinnedBytes(name, pin, join(pkg, '.cache')));
}
console.log(`copied sbuild-workspace.vsix, ${SECCOMP_FILE}, images/{${IMAGE_DIRS.join(',')}} and ${Object.keys(pins).join(', ')} to ${resources}`);
