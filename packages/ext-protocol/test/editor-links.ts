/*
 * Test only: the links an editor finds in an extension's message. The pattern is `LINK_REGEX` of VS Code
 * (src/vs/base/common/linkedText.ts, the same in 1.144.0 and 1.151.1), and Cursor 3.31.15 has the same one in its bundle.
 * The steps before it are `normalizeLinkedText` of src/vs/workbench/common/notifications.ts: at most 1000 characters,
 * each line break as a space, no blanks at the ends.
 */
const LINK_REGEX = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^\)\s]+)(?: (["'])(.+?)(\3))?\)/gi;
const MAX_MESSAGE_LENGTH = 1000;

export function editorLinks(message: string): string[] {
  const text = message.substring(0, MAX_MESSAGE_LENGTH).replace(/\r\n|\n|\r/g, ' ').trim();
  return [...text.matchAll(LINK_REGEX)].map((match) => match[0]);
}

/** File and folder names the pattern takes for a link, one for each target and title it knows. */
export const LINK_FORM_NAMES = [
  '[a](command:b)',
  'x [a b](COMMAND:c?%5B1%5D).ts',
  '[a](http://b)',
  '[a](https://b/c)',
  '[a](file:///b)',
  '[a](file:b "c")',
  "[a](command:b 'c')",
  '[a]](command:b) [c](command:d)',
] as const;
