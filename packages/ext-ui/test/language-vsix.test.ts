import { expect, test, vi } from 'vitest';
import { csharpDownloadFailedText, languageVsix, type LanguageVsixSource } from '../src/language-vsix.js';
import { CSHARP_VSIX, RUST_ANALYZER_VSIX } from '../src/languages.js';
import type { PinnedResult } from '../src/pinned-download.js';

// C# download design 4: which language VSIX comes from the extension and which from its publisher, and what the user is
// told. The download itself is pinned-download.test.ts.

const BYTES = Buffer.from('vsix');

function source(download: PinnedResult, resource: Buffer | null = BYTES) {
  const s = {
    readResource: vi.fn(async () => resource ?? undefined),
    download: vi.fn<LanguageVsixSource['download']>(async () => download),
    failed: vi.fn(),
    log: vi.fn(),
  };
  return s;
}

test('the C# extension is downloaded, never read from the resources', async () => {
  const s = source({ ok: true, bytes: BYTES, from: 'download' });
  expect(await languageVsix(CSHARP_VSIX, s)).toBe(BYTES);
  expect(s.readResource).not.toHaveBeenCalled();
  expect(s.failed).not.toHaveBeenCalled();
  const [name, pin] = s.download.mock.calls[0]!;
  expect(name).toBe('csharp-linux-x64.vsix');
  // Straight from pinned-resources.json, bundled into this extension.
  expect(pin).toMatchObject({ version: '11.10.5-ga83ff0cc93', size: 82044996, sha256: '18a4d1596add3361f2805f49ec3cf503cbda8c1c32a68cacfa1d26f4ebd637da' });
  expect(pin.url).toMatch(/^https:\/\/open-vsx\.org\//);
  expect(s.log.mock.calls).toEqual([[expect.stringMatching(/^language VSIX: download in \d+ ms$/)]]);
});

test.each(Object.values(RUST_ANALYZER_VSIX))('the bundled %s is read from the resources, without a download', async (file) => {
  const s = source({ ok: false, why: 'network' });
  expect(await languageVsix(file, s)).toBe(BYTES);
  expect(s.readResource).toHaveBeenCalledWith(file);
  expect(s.download).not.toHaveBeenCalled();
  expect(await languageVsix(file, source({ ok: false, why: 'network' }, null))).toBe(false);
});

test.each(['network', 'timeout', 'mismatch'] as const)('a failed download (%s) tells the user once and is no other failure', async (why) => {
  const s = source({ ok: false, why });
  expect(await languageVsix(CSHARP_VSIX, s)).toBe('told');
  expect(s.failed.mock.calls).toEqual([[why]]);
  expect(s.log.mock.calls).toEqual([[expect.stringMatching(new RegExp(`^language VSIX: ${why} in \\d+ ms$`))]]);
});

test('the end of the session tells nothing', async () => {
  const s = source({ ok: false, why: 'ended' });
  expect(await languageVsix(CSHARP_VSIX, s)).toBe(false);
  expect(s.failed).not.toHaveBeenCalled();
});

test('the notice says why, that editing goes on, and when it is tried again', () => {
  const texts = (['network', 'timeout', 'mismatch'] as const).map(csharpDownloadFailedText);
  expect(new Set(texts).size).toBe(3);
  for (const text of texts) {
    expect(text).toMatch(/^SchrodingerBuild: C# 확장을 받지 못했습니다\(/);
    expect(text).toContain('편집은 계속할 수 있습니다');
    expect(text).toContain('다음에 편집을 시작할 때 다시 받습니다');
  }
});
