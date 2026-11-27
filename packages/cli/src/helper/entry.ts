// The helper container's entry point (dist/helper/helper.mjs). Kept apart from main.ts so tests can
// import runHelper without starting a helper.
import { HELPER_EXIT_FLUSH_MS, runHelper } from './main.js';
import { HELPER_PATHS } from './paths.js';

// Nothing may reach stderr: an error message or a stack can carry a plaintext path (AGENTS.md).
const quit = () => process.exit(1);
process.on('uncaughtException', quit);
process.on('unhandledRejection', quit);

const code = await runHelper({ stdin: process.stdin, stdout: process.stdout, paths: { ...HELPER_PATHS } });
// stdin may still be open, so exit explicitly, but only once the last event has left: process.exit
// drops writes still queued for a pipe. A reader that is gone never drains it; the timer covers that.
const exit = () => process.exit(code);
process.stdout.write('', exit);
setTimeout(exit, HELPER_EXIT_FLUSH_MS);
