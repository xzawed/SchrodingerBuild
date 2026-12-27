// Fails when a default (release) extension bundle still carries dev-only hooks: the e2e harness of
// sbuild-ui and the layer-2 test commands of sbuild-workspace belong to dev builds only.
// Run after `pnpm --filter sbuild-ui package`. Exit 0: clean, 1: a hook was found, 2: a bundle is missing.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CHECKS = [
  { bundle: 'packages/ext-ui/dist/extension.cjs', hooks: ['SBUILD_DEV_SCRIPT', 'SBUILD_DEV_EXT_VOLUME', 'sbuild-e2e-ext', 'devEndSession', 'sbuild.layer2.untitled'] },
  { bundle: 'packages/ext-workspace/dist/extension.cjs', hooks: ['sbuild.ws.layer2', 'SBUILD_LAYER2'] },
];

let found = 0;
for (const { bundle, hooks } of CHECKS) {
  const file = fileURLToPath(new URL(`../${bundle}`, import.meta.url));
  if (!existsSync(file)) {
    console.error(`${bundle}: missing; build the extensions first`);
    process.exit(2);
  }
  const text = readFileSync(file, 'utf8');
  for (const hook of hooks) {
    if (text.includes(hook)) {
      console.error(`${bundle}: ${hook}`);
      found += 1;
    }
  }
}
if (found === 0) console.log('no dev hooks in the default bundles');
process.exit(found > 0 ? 1 : 0);
