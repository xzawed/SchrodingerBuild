import { join } from 'node:path';
import { isEncrypted, parseHeader } from '@sbuild/crypto';
import { TEMP_PREFIX, nodeFs, readHead } from './fs-util.js';

/** DEK versions used by this project's files in the repo. Reads only the header of each file. */
export async function scanRepoVersions(repoRoot: string, projectId: string): Promise<number[]> {
  const versions = new Set<number>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await nodeFs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
        continue;
      }
      if (!entry.isFile() || entry.name.startsWith(TEMP_PREFIX)) continue;
      const head = await readHead(nodeFs, abs);
      if (head === undefined || !isEncrypted(head)) continue;
      const header = parseHeader(head);
      if (header.projectId === projectId) versions.add(header.dekVersion);
    }
  }
  await walk(repoRoot);
  return [...versions].sort((a, b) => a - b);
}
