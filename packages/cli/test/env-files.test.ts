import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { UsageError } from '../src/args.js';
import { readEnvFiles } from '../src/env-files.js';
import { useTempDirs } from './helper-fixtures.js';

const tempDir = useTempDirs();

test('the files are read in order and the key of a later one wins', async () => {
  const dir = await tempDir();
  const [a, b] = [join(dir, 'a.env'), join(dir, 'b.env')];
  await writeFile(a, '# comment\r\nMODE=one\r\nONLY_A=1\r\n');
  await writeFile(b, 'MODE=two\n\nONLY_B= 2 ');

  expect(await readEnvFiles([a, b])).toEqual({ MODE: 'two', ONLY_A: '1', ONLY_B: ' 2 ' });
  expect(await readEnvFiles([b, a])).toMatchObject({ MODE: 'one' });
  expect(await readEnvFiles([])).toEqual({});
});

test('a file that cannot be read, or a line that is not KEY=VALUE, is a UsageError that never quotes the line', async () => {
  const dir = await tempDir();
  const [good, bad, missing] = [join(dir, 'good.env'), join(dir, 'bad.env'), join(dir, 'missing.env')];
  await writeFile(good, 'A=1\n');
  await writeFile(bad, 'A=1\ncanary\n');

  await expect(readEnvFiles([good, missing])).rejects.toThrow(new UsageError(`환경 변수 파일을 읽지 못했습니다: ${missing}`));
  await expect(readEnvFiles([dir])).rejects.toBeInstanceOf(UsageError);
  await expect(readEnvFiles([good, bad])).rejects.toThrow(new UsageError(`${bad}의 2번째 줄: 환경 변수는 키=값이어야 합니다`));
});
