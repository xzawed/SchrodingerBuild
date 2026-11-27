// Set by esbuild.mjs from package.json.
declare const __SBUILD_VERSION__: string;

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write(`${__SBUILD_VERSION__}\n`);
} else {
  process.stderr.write('usage: sbuild --version\n');
  process.exitCode = 2;
}
