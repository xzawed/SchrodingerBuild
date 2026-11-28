// Copies the workspace extension VSIX, the dev image build contexts and the pinned third-party files into
// resources/ for vsce. No package dependency on sbuild-workspace: the VSIX is taken from its dist folder.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinnedBytes } from './pinned.mjs';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const resources = join(pkg, 'resources');
const vsix = resolve(pkg, '..', 'ext-workspace', 'dist', 'sbuild-workspace.vsix');
const images = resolve(pkg, '..', '..', 'images');
const IMAGE_DIRS = ['common', 'dev-go', 'dev-python', 'dev-rust'];

if (!existsSync(vsix)) throw new Error(`missing ${vsix}; run pnpm --filter sbuild-workspace package first`);

rmSync(resources, { recursive: true, force: true });
mkdirSync(join(resources, 'images'), { recursive: true });
copyFileSync(vsix, join(resources, 'sbuild-workspace.vsix'));
for (const dir of IMAGE_DIRS) cpSync(join(images, dir), join(resources, 'images', dir), { recursive: true });
// M3-B design 5.2: rust-analyzer for Cursor, pinned (Cursor's marketplace lags the VS Code engine).
const pins = JSON.parse(readFileSync(join(pkg, 'pinned-resources.json'), 'utf8'));
for (const [name, pin] of Object.entries(pins)) {
  writeFileSync(join(resources, name), await pinnedBytes(name, pin, join(pkg, '.cache')));
}
console.log(`copied sbuild-workspace.vsix, images/{${IMAGE_DIRS.join(',')}} and ${Object.keys(pins).join(', ')} to ${resources}`);
