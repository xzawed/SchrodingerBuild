import { join } from 'node:path';
import { isEncrypted, parseHeader } from '@sbuild/crypto';
import { TEMP_PREFIX, nodeFs, readHead } from './fs-util.js';
import { READS_AT_ONCE, eachOf } from './parallel.js';

/** DEK versions used by this project's files in the repo. Reads only the header of each file. */
export async function scanRepoVersions(repoRoot: string, projectId: string): Promise<number[]> {
  const versions = new Set<number>();
  for (let folders = [repoRoot]; folders.length > 0; ) {
    const files: string[] = [];
    const below: string[] = [];
    await eachOf(folders, READS_AT_ONCE, async (dir) => {
      for (const entry of await nodeFs.readdir(dir, { withFileTypes: true })) {
        if (entry.name === '.git') continue;
        if (entry.isDirectory()) below.push(join(dir, entry.name));
        else if (entry.isFile() && !entry.name.startsWith(TEMP_PREFIX)) files.push(join(dir, entry.name));
      }
    });
    await eachOf(files, READS_AT_ONCE, async (abs) => {
      const head = await readHead(nodeFs, abs);
      if (head === undefined || !isEncrypted(head)) return;
      const header = parseHeader(head);
      if (header.projectId === projectId) versions.add(header.dekVersion);
    });
    folders = below;
  }
  return [...versions].sort((a, b) => a - b);
}
