/**
 * The list of excluded names as text, one per line, for the Settings field. Pure, shared by the UI
 * and the tests; keep this file free of Node/Electron/DOM imports.
 *
 * One of the default names ends with a carriage return: "Icon\r", the file in which the Finder
 * keeps the custom icon of a folder. A text field cannot hold that character (it turns it into a
 * line break), so it is shown as the two characters `\r` and turned back when the list is read.
 */

export function excludeNamesToText(names: string[]): string {
  return names.map((n) => n.replace(/\r/g, '\\r')).join('\n');
}

export function textToExcludeNames(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/\\r/g, '\r'))
    .filter(Boolean);
}
