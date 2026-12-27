import { expect, test } from 'vitest';
import { noticeText } from '../src/index.js';
import { LINK_FORM_NAMES, editorLinks } from './editor-links.js';

test('noticeText leaves no link in a message, whatever the names in it', () => {
  for (const name of LINK_FORM_NAMES) {
    // The pattern does take the name as it is: without this the check below would prove nothing.
    expect(editorLinks(`SchrodingerBuild: ${name}`), name).not.toEqual([]);
    expect(editorLinks(noticeText(`SchrodingerBuild: ${name}`)), name).toEqual([]);
    expect(editorLinks(noticeText(name.repeat(3))), name).toEqual([]);
  }
  // Two names side by side, a line break the editor turns into a space, and the cut at 1000 characters.
  expect(editorLinks(noticeText(['[a]', '(command:b)'].join('')))).toEqual([]);
  expect(editorLinks(noticeText('[a]\n(command:b)'))).toEqual([]);
  expect(editorLinks(noticeText(`${'a'.repeat(985)}[b](command:c)`))).toEqual([]);
});

test('noticeText adds one space to a link form and keeps every other text', () => {
  expect(noticeText('x [a](command:b).ts')).toBe('x [a] (command:b).ts');
  for (const name of LINK_FORM_NAMES) expect(noticeText(name).replaceAll('] (', ']('), name).toBe(name);
  for (const text of ['', 'src/app/[slug]/page.tsx', 'a (1).txt', '한글 [가] (나).md', 'a[0](1', 'x\ny']) {
    expect(noticeText(text)).toBe(text.replace('](', '] ('));
  }
});
