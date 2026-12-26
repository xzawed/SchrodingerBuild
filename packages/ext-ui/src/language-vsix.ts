import pins from '../pinned-resources.json';
import type { Pin, PinnedFailure, PinnedResult } from './pinned-download.js';

// Where the bytes of a language VSIX come from (C# download design 4): this extension's resources, or, for one this
// extension may not carry, the place it was published. `bundled` in pinned-resources.json says which. No vscode.

const DOWNLOADED = new Map<string, Pin>(
  Object.entries(pins).flatMap(([name, { version, size, sha256, url, bundled }]) => (bundled ? [] : [[name, { version, size, sha256, url }]])),
);

export interface LanguageVsixSource {
  /** The bytes of a bundled one; undefined when they cannot be read. */
  readResource(resource: string): Promise<Buffer | undefined>;
  download(name: string, pin: Pin): Promise<PinnedResult>;
  /** Tells the user that the download failed. */
  failed(why: Exclude<PinnedFailure, 'ended'>): void;
  log(line: string): void;
}

/** The VSIX's bytes, `'told'` when its download failed and the user knows, or false for any other failure. */
export async function languageVsix(resource: string, source: LanguageVsixSource): Promise<Buffer | 'told' | false> {
  const pin = DOWNLOADED.get(resource);
  if (pin === undefined) return (await source.readResource(resource)) ?? false;
  const startedAt = performance.now();
  const result = await source.download(resource, pin);
  source.log(`language VSIX: ${result.ok ? result.from : result.why} in ${Math.round(performance.now() - startedAt)} ms`);
  if (result.ok) return result.bytes;
  if (result.why === 'ended') return false;
  source.failed(result.why);
  return 'told';
}

export const CSHARP_DOWNLOADING_TEXT =
  'SchrodingerBuild: C# 확장(약 82 MB)을 Open VSX에서 받습니다. 받는 동안에도 편집할 수 있습니다.';

const WHY: Record<Exclude<PinnedFailure, 'ended'>, string> = {
  network: '연결 실패',
  timeout: '시간 초과',
  mismatch: '받은 내용이 정해 둔 파일과 다름',
};

export function csharpDownloadFailedText(why: Exclude<PinnedFailure, 'ended'>): string {
  return `SchrodingerBuild: C# 확장을 받지 못했습니다(${WHY[why]}). 편집은 계속할 수 있습니다. 다음에 편집을 시작할 때 다시 받습니다.`;
}
