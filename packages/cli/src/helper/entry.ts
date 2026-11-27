// The helper container's entry point (dist/helper/helper.mjs). Kept apart from main.ts so tests can
// import runHelper without starting a helper.
import { runHelper } from './main.js';
import { HELPER_PATHS } from './paths.js';

// Nothing may reach stderr: an error message or a stack can carry a plaintext path (AGENTS.md).
const quit = () => process.exit(1);
process.on('uncaughtException', quit);
process.on('unhandledRejection', quit);

const code = await runHelper({ stdin: process.stdin, stdout: process.stdout, paths: { ...HELPER_PATHS } });
// stdin may still be open; the exit code is the result.
process.exit(code);
