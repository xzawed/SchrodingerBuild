/**
 * The text of an editor message (`showWarningMessage` and the like). Both editors read `[label](target)` in a message as
 * a link, and a file name, a path or a server's answer in it can have that form. Messages of this product have no links:
 * names are shown as text, never as a link. One space between `]` and `(` ends the form, also where two names or the
 * message's own words meet. The name stays readable, and the editor's file search, which looks for the parts around a
 * space one by one, still finds the file. Only for what is shown: never for a path that is used, a file or a log.
 */
export function noticeText(message: string): string {
  return message.replaceAll('](', '] (');
}
