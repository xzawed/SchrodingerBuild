// Copies the workspace extension VSIX and the dev image build contexts into resources/ for vsce.
// No package dependency on sbuild-workspace: the VSIX is taken from its dist folder.
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
console.log(`copied sbuild-workspace.vsix and images/{${IMAGE_DIRS.join(',')}} to ${resources}`);
