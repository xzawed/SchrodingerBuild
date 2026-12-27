// Dev builds only (dev-harness.ts): the C# download measurement needs an empty extensions volume, and the user's
// `sbuild-<kind>-ext` must stay as it is (C# download plan C4). No vscode.

const NAME = /^sbuild-e2e-ext-[a-z0-9][a-z0-9-]{0,31}$/;
const MOUNT = /^type=volume,source=sbuild-(?:code|cursor)-ext,(?=target=)/;

/** `runArgs`' result with the volume `name` in place of the extensions volume. */
export function withExtVolume(args: readonly string[], name: string): string[] {
  if (!NAME.test(name)) throw new TypeError('invalid e2e volume name');
  if (args.filter((a) => MOUNT.test(a)).length !== 1) throw new TypeError('not one extensions volume');
  return args.map((a) => a.replace(MOUNT, `type=volume,source=${name},`));
}
