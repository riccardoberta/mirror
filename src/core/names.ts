/**
 * File-name rules of the destinations. OneDrive / SharePoint: Microsoft, "Restrictions and limitations
 * in OneDrive and SharePoint". A Windows disk (the remote disk) shares most of them, but not the ones
 * that only exist for OneDrive and SharePoint: see `NameRules`.
 * We validate names before planning so that unsupported items are reported, never silently skipped.
 */

/**
 * Which destination the names are for. `windows` is a disk with Windows rules (the remote disk): it
 * takes `.lock`, `desktop.ini`, names with `_vti_` and names starting with `~$`, which only OneDrive
 * and SharePoint refuse.
 */
export type NameRules = 'onedrive' | 'windows';

// eslint-disable-next-line no-control-regex
const INVALID_CHARS = /["*:<>?/\\|\u0000-\u001f\u007f]/;

/**
 * Characters that OneDrive and Windows (NTFS/Win32) refuse in a file name but macOS allows, with the
 * look-alike each one is stored as at the destination (the full-width form of the same character).
 * The substitution is applied to the name used at the destination only: the local file is never
 * renamed. It is one-way by design: nothing is ever converted back, items are matched by their
 * destination name, so a local name that already contains a full-width character is left as it is.
 */
const SUBSTITUTES: Record<string, string> = {
  '"': '\uFF02', // ＂
  '*': '\uFF0A', // ＊
  ':': '\uFF1A', // ：
  '<': '\uFF1C', // ＜
  '>': '\uFF1E', // ＞
  '?': '\uFF1F', // ？
  '\\': '\uFF3C', // ＼
  '|': '\uFF5C', // ｜
};
const SUBSTITUTED = /["*:<>?\\|]/g;

/** Name an item gets at the destination: the local name with the forbidden characters substituted. */
export function toDestinationName(name: string): string {
  return name.replace(SUBSTITUTED, (c) => SUBSTITUTES[c]!);
}

/** Office lock files ("~$report.docx"): temporary, owned by the application that has the document open. */
export function isOfficeLockFile(name: string): boolean {
  return name.startsWith('~$');
}

export interface NameValidation {
  ok: boolean;
  reason?: string;
}

/** Checks a name against the rules of the destination (OneDrive when not said otherwise). */
export function validateName(name: string, rules: NameRules = 'onedrive'): NameValidation {
  if (name.length === 0) return { ok: false, reason: 'empty name' };
  if (name === '.' || name === '..') return { ok: false, reason: 'reserved name' };
  if (name.length > 255) return { ok: false, reason: 'name longer than 255 characters' };
  const m = INVALID_CHARS.exec(name);
  if (m) return { ok: false, reason: `contains forbidden character ${describeChar(m[0])}` };
  if (name !== name.trim()) return { ok: false, reason: 'leading or trailing whitespace' };
  if (name.endsWith('.')) return { ok: false, reason: 'ends with a period' };
  // Device names, with or without an extension: refused by Windows, and so by OneDrive.
  const stem = (name.split('.')[0] ?? '').toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM\d|LPT\d)$/.test(stem)) return { ok: false, reason: 'reserved name' };
  if (rules === 'windows') return { ok: true };
  // OneDrive and SharePoint only.
  if (name.startsWith('~$')) return { ok: false, reason: 'starts with "~$" (Office temporary file)' };
  if (name === '.lock' || name.toLowerCase() === 'desktop.ini') return { ok: false, reason: 'reserved name on OneDrive' };
  if (name.includes('_vti_')) return { ok: false, reason: 'contains "_vti_"' };
  return { ok: true };
}

/** The OneDrive rules: also used for the names of destination folders, whatever the destination. */
export function validateOneDriveName(name: string): NameValidation {
  return validateName(name, 'onedrive');
}

function describeChar(c: string): string {
  const code = c.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return `U+${code.toString(16).padStart(4, '0').toUpperCase()}`;
  return `"${c}"`;
}

/**
 * Key used to detect collisions on a case-insensitive, normalization-insensitive store.
 * Two sibling names with the same key cannot coexist on OneDrive.
 */
export function collisionKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/** Normalized key for matching local and remote relative paths. */
export function pathKey(relPath: string): string {
  return relPath
    .split('/')
    .map((s) => collisionKey(s))
    .join('/');
}

export function joinRel(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`;
}

export function parentOf(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? '' : relPath.slice(0, i);
}

export function baseName(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? relPath : relPath.slice(i + 1);
}

export function depthOf(relPath: string): number {
  return relPath === '' ? 0 : relPath.split('/').length;
}
