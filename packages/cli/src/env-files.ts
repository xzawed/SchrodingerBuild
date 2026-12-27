import { readFile } from 'node:fs/promises';
import { parseEnvFile, UsageError } from './args.js';

/** The files of --env-file in order; a later file's key wins. */
export async function readEnvFiles(paths: readonly string[]): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const path of paths) {
    const text = await readFile(path, 'utf8').catch(() => {
      throw new UsageError(`환경 변수 파일을 읽지 못했습니다: ${path}`);
    });
    Object.assign(env, parseEnvFile(text, path));
  }
  return env;
}
