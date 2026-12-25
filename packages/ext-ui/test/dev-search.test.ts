import { describe, expect, it } from 'vitest';
import { countSearchResults } from '../src/dev-search.js';

const NEEDLE = 'CONTENT-CANARY-0123';

describe('countSearchResults', () => {
  it('counts matches and the files that hold them', () => {
    const text = ['3 results - 2 files', '', 'a/one.txt:', `  1: ${NEEDLE}`, `  4: x ${NEEDLE} y ${NEEDLE}`, '', 'b/two.txt:', `  2: ${NEEDLE}`, ''].join('\n');
    expect(countSearchResults(text, NEEDLE)).toEqual({ matches: 4, files: 2 });
  });

  it('does not count the query header, context lines without the needle or a file with no match', () => {
    const text = [`# Query: ${NEEDLE}`, '# Flags: CaseSensitive', '', '1 result - 1 file', '', 'a.txt:', '  1  context', `  2: ${NEEDLE}`, '', 'c.txt:', '  9  context', ''].join('\n');
    expect(countSearchResults(text, NEEDLE)).toEqual({ matches: 1, files: 1 });
  });

  it('reads CRLF text and reports zero for an empty result', () => {
    expect(countSearchResults(`a b/c d.txt:\r\n  12: ${NEEDLE}\r\n`, NEEDLE)).toEqual({ matches: 1, files: 1 });
    expect(countSearchResults('No Results', NEEDLE)).toEqual({ matches: 0, files: 0 });
    expect(countSearchResults('', NEEDLE)).toEqual({ matches: 0, files: 0 });
  });

  it('refuses an empty needle, which would match everything', () => {
    expect(() => countSearchResults('a.txt:\n  1: x\n', '')).toThrow();
  });
});
