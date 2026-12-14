/**
 * The part of Git's ignore rules that Mirror needs: whether a *folder* is ignored by the
 * `.gitignore` files of the repository it is in. Used to tell build output (a `dist` that the
 * project's own `.gitignore` lists) from a folder that merely has such a name.
 *
 * Patterns follow gitignore(5): `#` comments, `!` negation, a trailing `/` (folders only: all we
 * test), patterns with a `/` anchored to the folder of their `.gitignore`, `*`, `?`, `[…]`, `**`.
 * Not read: the user's global ignore file. A folder inside an ignored folder is ignored too; the
 * caller carries that down (see `GitContext`).
 */

export interface IgnoreRule {
  negated: boolean;
  /** Tested against the folder's path relative to the folder holding the `.gitignore`. */
  regex: RegExp;
}

export function parseGitIgnore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    // Trailing spaces count only when escaped.
    let line = raw.replace(/(?<!\\)\s+$/, '');
    if (line === '' || line.startsWith('#')) continue;
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    }
    if (line.endsWith('/')) line = line.slice(0, -1);
    if (line === '') continue;
    const regex = patternToRegex(line);
    if (regex) rules.push({ negated, regex });
  }
  return rules;
}

function patternToRegex(pattern: string): RegExp | undefined {
  // A slash at the start or in the middle anchors the pattern to the .gitignore's folder.
  const anchored = pattern.includes('/');
  if (pattern.startsWith('/')) pattern = pattern.slice(1);
  let re = anchored ? '^' : '^(?:.*/)?';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        const atStart = i === 0 || pattern[i - 1] === '/';
        const after = pattern[i + 2];
        if (atStart && after === '/') {
          re += '(?:.*/)?'; // "**/": any number of folders, none included
          i += 3;
          continue;
        }
        if (atStart && after === undefined) {
          re += '.*'; // "/**" at the end: everything inside
          i += 2;
          continue;
        }
        // "**" elsewhere behaves like "*".
        re += '[^/]*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i++;
    } else if (c === '?') {
      re += '[^/]';
      i++;
    } else if (c === '[') {
      const end = pattern.indexOf(']', pattern[i + 1] === '!' || pattern[i + 1] === '^' ? i + 3 : i + 2);
      if (end < 0) {
        re += '\\[';
        i++;
      } else {
        let cls = pattern.slice(i + 1, end);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        re += `[${cls.replace(/\\/g, '\\\\')}]`;
        i = end + 1;
      }
    } else if (c === '\\' && i + 1 < pattern.length) {
      re += escapeRegex(pattern[i + 1]!);
      i += 2;
    } else {
      re += escapeRegex(c);
      i++;
    }
  }
  try {
    return new RegExp(re + '$');
  } catch {
    return undefined; // a malformed pattern matches nothing, as in Git
  }
}

function escapeRegex(c: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c;
}

/** The `.gitignore` files in effect in a folder of a repository, from the repository root down. */
export interface GitContext {
  layers: { /** Folder of the `.gitignore`, relative to the scan root ('' for the root). */ base: string; rules: IgnoreRule[] }[];
  /** The folder itself is ignored, so everything in it is. */
  ignored: boolean;
}

/**
 * Whether the folder at `relPath` (relative to the scan root) is ignored: the deepest `.gitignore`
 * with a matching pattern decides, and in a file the last matching pattern wins.
 */
export function isIgnoredFolder(ctx: GitContext, relPath: string): boolean {
  if (ctx.ignored) return true;
  for (let l = ctx.layers.length - 1; l >= 0; l--) {
    const layer = ctx.layers[l]!;
    const rel = layer.base === '' ? relPath : relPath.slice(layer.base.length + 1);
    let verdict: boolean | undefined;
    for (const rule of layer.rules) if (rule.regex.test(rel)) verdict = !rule.negated;
    if (verdict !== undefined) return verdict;
  }
  return false;
}
