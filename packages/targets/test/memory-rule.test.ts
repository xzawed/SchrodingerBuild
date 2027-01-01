import { parseProjectConfig } from '@sbuild/ext-protocol';
import { describe, expect, it } from 'vitest';
import { parseTargets, TargetsConfigError } from '../src/targets.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** The size `dev.memory` gives the editor, `invalid`, or undefined when it says nothing. */
function devMemory(value: string): number | 'invalid' | undefined {
  const { dev, devError } = parseProjectConfig(`dev:\n  memory: ${value}\n`);
  if (devError === undefined) return dev?.memoryBytes;
  expect(devError).toBe('dev.memory');
  return 'invalid';
}

/** The size a target's `build.memory` gives the CLI, or `invalid`. */
function buildMemory(value: string): number | 'invalid' {
  const text = `targets:
  api:
    build: { dockerfile: b.Dockerfile, command: [make], artifacts: [out], memory: ${value} }
    run: { dockerfile: r.Dockerfile, command: [./out/app] }
`;
  try {
    return parseTargets(text).get('api')!.build.memoryBytes;
  } catch (err) {
    if (!(err instanceof TargetsConfigError)) throw err;
    expect(err.item).toBe('targets.api.build.memory');
    return 'invalid';
  }
}

describe('memory rule', () => {
  // ext-protocol carries its own copy, as with the target name (name-rule.test.ts).
  it("the editor's dev.memory and the CLI's build.memory read every value alike", () => {
    const sizes: [string, number][] = [
      ['64m', 64 * MIB],
      ['64M', 64 * MIB],
      ['65536k', 64 * MIB],
      ['65536K', 64 * MIB],
      ['065m', 65 * MIB],
      ['1500m', 1500 * MIB],
      ['4g', 4 * GIB],
      ['4G', 4 * GIB],
      ['"4g"', 4 * GIB],
      ['64g', 64 * GIB],
      ['67108864k', 64 * GIB],
    ];
    for (const [value, bytes] of sizes) expect([devMemory(value), buildMemory(value)], value).toEqual([bytes, bytes]);

    const invalid = [
      ...['63m', '65535k', '64k', '65g', '65537m', '67108865k', '0g', '99999999999999999999g'],
      ...['4gb', '4t', '4', '4096', '4294967296', 'g', '1.5g', '1e3m', '0x4g', '-4g', '+4g', '"4 g"', '" 4g"', '"4g\\n"', '""'],
      ...['true', '[4g]', '{ a: 4g }', '４g'],
    ];
    for (const value of invalid) expect([devMemory(value), buildMemory(value)], value).toEqual(['invalid', 'invalid']);
  });

  it('no value is no setting for both: the CLI takes its 2 GiB, and the editor what run-flags.json holds', () => {
    for (const value of ['', 'null', '~']) expect([devMemory(value), buildMemory(value)], value).toEqual([undefined, 2 * GIB]);
  });
});
