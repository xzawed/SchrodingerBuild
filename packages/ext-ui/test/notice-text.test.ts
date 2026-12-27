import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

// This package is CommonJS (no import.meta); vitest defines __dirname for test files.
const SRC = join(__dirname, '..', 'src');

// What the helper does to a name is tested in ext-protocol and, for the paths in messages, in ext-workspace. Here a
// message can carry a server's answer (`tokenCheckFailed`); no other text holds a name from outside the product.
test('every message of this extension goes through noticeText', () => {
  const shown: string[] = [];
  for (const file of readdirSync(SRC).filter((name) => name.endsWith('.ts'))) {
    for (const [, argument] of readFileSync(join(SRC, file), 'utf8').matchAll(/\bshow(?:Warning|Information|Error)Message\(([^,)]*)/g)) {
      shown.push(`${file}: ${argument}`);
    }
  }
  expect(shown).not.toEqual([]);
  expect(shown.filter((call) => !call.includes(': noticeText('))).toEqual([]);
});
