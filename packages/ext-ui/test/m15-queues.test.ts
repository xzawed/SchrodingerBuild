// M15 Task 5: the arm64 measurement (scripts/e2e/m15-editor.mjs) against the real queue parser and the real crypto.
// What its queues may hold is scripts/e2e/m15-editor.test.mjs's to check.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import * as crypto from '@sbuild/crypto';
import { parseQueue } from '../src/dev-queue.js';

const e2e = join(__dirname, '..', '..', '..', 'scripts', 'e2e');
const PROJECT = '00000000-0000-4000-8000-000000000000';

test.each(['queue-rust.json', 'queue-csharp.json'])('%s parses, and waits for the very text it saves', (f) => {
  const text = readFileSync(join(e2e, 'm15', f), 'utf8')
    .replace(/"\{\{file:([a-z0-9.-]+)\}\}"/g, (_, script: string) => JSON.stringify(readFileSync(join(e2e, 'm3b', script), 'utf8')))
    .replaceAll('{{projectId}}', PROJECT)
    .replace(/\{\{(startMs|rustAnalyzerPin)\}\}/g, '1');
  expect(text).not.toContain('{{');
  const { steps } = parseQueue(JSON.parse(text));
  const edit = steps.find((s) => s.step === 'editUnsaved');
  if (edit?.step !== 'editUnsaved') throw new Error('no edit');
  const sha256 = createHash('sha256').update(edit.content).digest('hex');
  expect(steps).toContainEqual(expect.objectContaining({ step: 'waitFor', condition: { kind: 'fileSha256', path: edit.path, sha256 } }));
});

test('the clone is written and read as the product does', async () => {
  const { seal, unseal } = (await import(pathToFileURL(join(e2e, 'm15-editor.mjs')).href)) as {
    seal: (c: typeof crypto, keys: object, relPath: string, text: string) => Buffer;
    unseal: (c: typeof crypto, keys: object, relPath: string, data: Buffer) => Buffer;
  };
  const keys = { projectId: PROJECT, version: 3, key: Buffer.alloc(32, 5) };
  const data = seal(crypto, keys, 'src/main.rs', 'fn main() {}\n');
  expect(crypto.parseHeader(data)).toMatchObject({ projectId: PROJECT, dekVersion: 3 });
  expect(unseal(crypto, keys, 'src/main.rs', data).toString()).toBe('fn main() {}\n');
  expect(() => unseal(crypto, keys, 'src/other.rs', data)).toThrow();
  expect(() => unseal(crypto, { ...keys, projectId: PROJECT.replace('4', '5') }, 'src/main.rs', data)).toThrow();
});
