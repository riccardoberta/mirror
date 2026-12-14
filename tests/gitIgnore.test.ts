import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isIgnoredFolder, parseGitIgnore, type GitContext } from '../src/core/gitIgnore.js';
import { makeTempDir } from './helpers.js';

const ctx = (text: string, base = ''): GitContext => ({ layers: [{ base, rules: parseGitIgnore(text) }], ignored: false });

describe('gitignore rules for folders', () => {
  it('matches a plain name at any depth, with or without the trailing slash', () => {
    for (const text of ['dist', 'dist/']) {
      expect(isIgnoredFolder(ctx(text), 'dist')).toBe(true);
      expect(isIgnoredFolder(ctx(text), 'packages/app/dist')).toBe(true);
      expect(isIgnoredFolder(ctx(text), 'distribution')).toBe(false);
      expect(isIgnoredFolder(ctx(text), 'dist2')).toBe(false);
    }
  });

  it('anchors a pattern with a slash to the folder of its .gitignore', () => {
    expect(isIgnoredFolder(ctx('/build/'), 'build')).toBe(true);
    expect(isIgnoredFolder(ctx('/build/'), 'app/build')).toBe(false);
    expect(isIgnoredFolder(ctx('bin/cache'), 'bin/cache')).toBe(true);
    expect(isIgnoredFolder(ctx('bin/cache'), 'tools/bin/cache')).toBe(false);
  });

  it('understands *, ?, [...] and **', () => {
    expect(isIgnoredFolder(ctx('*.egg-info'), 'src/pkg.egg-info')).toBe(true);
    expect(isIgnoredFolder(ctx('out?'), 'out1')).toBe(true);
    expect(isIgnoredFolder(ctx('out?'), 'out')).toBe(false);
    expect(isIgnoredFolder(ctx('[Bb]uild'), 'Build')).toBe(true);
    expect(isIgnoredFolder(ctx('[!b]uild'), 'build')).toBe(false);
    expect(isIgnoredFolder(ctx('**/ios/**/Pods/'), 'app/ios/Pods')).toBe(true);
    expect(isIgnoredFolder(ctx('**/ios/**/Pods/'), 'ios/Runner/x/Pods')).toBe(true);
    expect(isIgnoredFolder(ctx('**/ios/**/Pods/'), 'android/Pods')).toBe(false);
    expect(isIgnoredFolder(ctx('docs/**'), 'docs/api/v1')).toBe(true);
    expect(isIgnoredFolder(ctx('a*b'), 'a/b')).toBe(false);
  });

  it('skips comments and blank lines, and takes escapes literally', () => {
    const c = ctx('# dist\n\n\\#notes\n\\!keep\nname with space\ntrailing   \n');
    expect(isIgnoredFolder(c, 'dist')).toBe(false);
    expect(isIgnoredFolder(c, '#notes')).toBe(true);
    expect(isIgnoredFolder(c, '!keep')).toBe(true);
    expect(isIgnoredFolder(c, 'name with space')).toBe(true);
    expect(isIgnoredFolder(c, 'trailing')).toBe(true);
  });

  it('lets the last matching pattern of a file win, negations included', () => {
    expect(isIgnoredFolder(ctx('build\n!build'), 'build')).toBe(false);
    expect(isIgnoredFolder(ctx('!build\nbuild'), 'build')).toBe(true);
    expect(isIgnoredFolder(ctx('build\n!/app/build'), 'app/build')).toBe(false);
    expect(isIgnoredFolder(ctx('build\n!/app/build'), 'lib/build')).toBe(true);
  });

  it('lets the deepest .gitignore with a matching pattern decide', () => {
    const c: GitContext = { layers: [{ base: '', rules: parseGitIgnore('dist') }, { base: 'app', rules: parseGitIgnore('!dist\n/out') }], ignored: false };
    expect(isIgnoredFolder(c, 'app/dist')).toBe(false);
    expect(isIgnoredFolder(c, 'app/out')).toBe(true);
    expect(isIgnoredFolder(c, 'app/sub/out')).toBe(false);
    expect(isIgnoredFolder(c, 'app/sub/dist')).toBe(false);
  });

  it('treats everything inside an ignored folder as ignored', () => {
    expect(isIgnoredFolder({ ...ctx(''), ignored: true }, 'anything/at/all')).toBe(true);
  });

  it('agrees with git itself on a set of patterns and folders', async () => {
    // Checked against the real git, when there is one: a wrong "ignored" would leave a folder out of the mirror.
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
    } catch {
      return;
    }
    const text = ['dist', '/build/', 'out/', '*.egg-info/', '**/ios/**/Pods/', 'docs/**', 'bin/cache', '[Tt]arget', 'a?c', 'x/**/z', '!app/dist', 'with space/', '\\#hash'].join('\n');
    const folders = ['dist', 'app/dist', 'lib/dist', 'build', 'app/build', 'out', 'app/out', 'pkg.egg-info', 'src/pkg.egg-info', 'ios/Pods', 'app/ios/a/b/Pods', 'android/Pods',
      'docs/api', 'docs/keep', 'bin/cache', 'tools/bin/cache', 'target', 'Target', 'app/Target', 'abc', 'a/c', 'x/z', 'x/y/z', 'x/y/y/z', 'with space', '#hash', 'src', 'app'];
    const repo = await makeTempDir({ '.gitignore': text });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    for (const f of folders) await fs.mkdir(path.join(repo, f), { recursive: true });
    const c = ctx(text);
    const verdicts = (inherit: boolean): string[] => folders.filter((f) => {
      // Like the scanner: a folder inside an ignored folder is ignored.
      const parts = f.split('/');
      for (let i = 1; inherit && i < parts.length; i++) if (isIgnoredFolder(c, parts.slice(0, i).join('/'))) return true;
      return isIgnoredFolder(c, f);
    });
    let out = '';
    try {
      out = execFileSync('git', ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '--stdin'], { cwd: repo, input: folders.map((f) => `${f}/`).join('\n') + '\n', encoding: 'utf8' });
    } catch (e) {
      out = (e as { stdout?: string }).stdout ?? '';
    }
    const gitSays = out.split('\n').filter(Boolean).map((l) => l.replace(/\/$/, ''));
    expect(verdicts(true).sort()).toEqual(gitSays.sort());
  });
});
