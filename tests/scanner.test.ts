import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ScanError, scanLocal, scanOptionsFrom, sourcePathOf } from '../src/core/scanner.js';
import { DEFAULT_ENGINE_OPTIONS } from '../src/core/types.js';
import { makeTempDir } from './helpers.js';

const opts = () => scanOptionsFrom(DEFAULT_ENGINE_OPTIONS, 10);

/** True when the filesystem holding `dir` folds case (macOS default, Windows). */
async function isCaseInsensitive(dir: string): Promise<boolean> {
  const probe = path.join(dir, '.case-probe');
  await fs.mkdir(probe, { recursive: true });
  await fs.writeFile(path.join(probe, 'a'), '1');
  await fs.writeFile(path.join(probe, 'A'), '2');
  const n = (await fs.readdir(probe)).length;
  await fs.rm(probe, { recursive: true, force: true });
  return n === 1;
}

describe('scanLocal', () => {
  it('inventories files, folders and empty folders; excludes macOS noise', async () => {
    const dir = await makeTempDir({
      'a.txt': 'A',
      'sub/b.txt': 'BB',
      'sub/empty': null,
      '.hidden': 'h',
      '.DS_Store': 'x',
      'sub/._b.txt': 'apple-double',
      'Bundle.app/Contents/Info.plist': '<plist/>',
    });
    const inv = await scanLocal(dir, opts());
    expect([...inv.entries.keys()].sort()).toEqual(
      ['.hidden', 'Bundle.app', 'Bundle.app/Contents', 'Bundle.app/Contents/Info.plist', 'a.txt', 'sub', 'sub/b.txt', 'sub/empty'].sort(),
    );
    expect(inv.entries.get('sub/empty')?.kind).toBe('dir');
    expect(inv.entries.get('sub/b.txt')?.size).toBe(2);
    expect(inv.excluded.sort()).toEqual(['.DS_Store', 'sub/._b.txt']);
    expect(inv.problems).toEqual([]);
  });

  it('reports symlinks without following them', async () => {
    const dir = await makeTempDir({ 'real.txt': 'r', 'folder/x.txt': 'x' });
    await fs.symlink(path.join(dir, 'real.txt'), path.join(dir, 'link.txt'));
    await fs.symlink('/etc', path.join(dir, 'etc-link'));
    const inv = await scanLocal(dir, opts());
    expect(inv.entries.has('link.txt')).toBe(false);
    expect(inv.entries.has('etc-link')).toBe(false);
    expect(inv.problems.map((p) => [p.kind, p.relPath]).sort()).toEqual([
      ['symlink', 'etc-link'],
      ['symlink', 'link.txt'],
    ]);
  });

  it('reports invalid names and does not descend into invalid folders', async () => {
    const dir = await makeTempDir({ 'ends with a period.': 'x', 'aux/inner.txt': 'y', 'ok.txt': 'z', 'CON': 'c', '.photo.jpg.icloud': 'p', '~$folder/f.txt': 'f' });
    const inv = await scanLocal(dir, opts());
    expect([...inv.entries.keys()]).toEqual(['ok.txt']);
    expect(inv.problems.map((p) => p.relPath).sort()).toEqual(['.photo.jpg.icloud', 'CON', 'aux', 'ends with a period.', '~$folder']);
    expect(inv.problems.find((p) => p.relPath === '.photo.jpg.icloud')?.kind).toBe('cloudPlaceholder');
    expect(inv.problems.filter((p) => p.kind === 'invalidName').map((p) => p.relPath).sort()).toEqual(['CON', 'aux', 'ends with a period.', '~$folder']);
  });

  it('applies the name rules of the destination: a Windows disk takes what only OneDrive refuses', async () => {
    const dir = await makeTempDir({ '.venv/.lock': '', 'a_vti_b.txt': 'v', '~$folder/f.txt': 'f', 'CON': 'c', 'ends with a period.': 'x', 'ok.txt': 'z' });
    const onedrive = await scanLocal(dir, opts());
    expect(onedrive.problems.map((p) => p.relPath).sort()).toEqual(['.venv/.lock', 'CON', 'a_vti_b.txt', 'ends with a period.', '~$folder']);
    const windows = await scanLocal(dir, { ...opts(), nameRules: 'windows' });
    expect(windows.problems.map((p) => p.relPath).sort()).toEqual(['CON', 'ends with a period.']);
    expect([...windows.entries.keys()].sort()).toEqual(['.venv', '.venv/.lock', 'a_vti_b.txt', 'ok.txt', '~$folder', '~$folder/f.txt']);
  });

  it('gives items with forbidden characters a substituted name at the destination, and keeps the path on disk', async () => {
    const dir = await makeTempDir({
      'Gestione Domande | Servizi Online.webloc': 'link',
      'Docs/LETTERE PER L?ESTRAZIONE.pdf': 'pdf',
      'Dir: one/plain.txt': 'plain',
      'Dir: one/say "hi" <now>.txt': 'quoted',
      'già？fullwidth.txt': 'kept',
      'ok.txt': 'ok',
    });
    const inv = await scanLocal(dir, opts());
    expect(inv.problems).toEqual([]);
    expect([...inv.entries.keys()].sort()).toEqual(
      ['Dir： one', 'Dir： one/plain.txt', 'Dir： one/say ＂hi＂ ＜now＞.txt', 'Docs', 'Docs/LETTERE PER L？ESTRAZIONE.pdf', 'Gestione Domande ｜ Servizi Online.webloc', 'già？fullwidth.txt', 'ok.txt'].sort(),
    );
    // The name is the destination one; the path on disk is kept only where it differs.
    expect(inv.entries.get('Docs/LETTERE PER L？ESTRAZIONE.pdf')).toMatchObject({ name: 'LETTERE PER L？ESTRAZIONE.pdf', sourceRelPath: 'Docs/LETTERE PER L?ESTRAZIONE.pdf' });
    expect(inv.entries.get('Dir： one')).toMatchObject({ name: 'Dir： one', kind: 'dir', sourceRelPath: 'Dir: one' });
    // A plain name inside a substituted folder still needs the real path of its parent.
    expect(inv.entries.get('Dir： one/plain.txt')).toMatchObject({ name: 'plain.txt', sourceRelPath: 'Dir: one/plain.txt' });
    for (const rel of ['ok.txt', 'Docs', 'già？fullwidth.txt']) expect(inv.entries.get(rel)?.sourceRelPath, rel).toBeUndefined();
    // Every entry can be read back from disk through sourcePathOf.
    expect(await fs.readFile(sourcePathOf(dir, inv.entries.get('Dir： one/say ＂hi＂ ＜now＞.txt')!), 'utf8')).toBe('quoted');
    expect(await fs.readFile(sourcePathOf(dir, inv.entries.get('ok.txt')!), 'utf8')).toBe('ok');
  });

  it('reports two names that become the same destination name, instead of letting one overwrite the other', async () => {
    const dir = await makeTempDir({ 'what?.txt': 'ascii', 'what？.txt': 'fullwidth', 'other.txt': 'o' });
    const inv = await scanLocal(dir, opts());
    expect([...inv.entries.keys()]).toEqual(['other.txt']);
    const collisions = inv.problems.filter((p) => p.kind === 'caseCollision');
    expect(collisions.map((p) => p.relPath)).toEqual(['what？.txt', 'what？.txt']);
    expect(collisions.map((p) => p.sourceRelPath ?? p.relPath).sort()).toEqual(['what?.txt', 'what？.txt'].sort());
  });

  it('skips Office lock files ("~$…") like the configured exclusions, without reporting them', async () => {
    const dir = await makeTempDir({ 'Curriculum/~$ - CV - WebSite.docx': 'lock', 'Curriculum/CV - WebSite.docx': 'cv', '~$nvenzione.rtf': 'lock', '~ not a lock.txt': 'n' });
    const inv = await scanLocal(dir, opts());
    expect(inv.problems).toEqual([]);
    expect([...inv.entries.keys()].sort()).toEqual(['Curriculum', 'Curriculum/CV - WebSite.docx', '~ not a lock.txt']);
    expect(inv.excluded.sort()).toEqual(['Curriculum/~$ - CV - WebSite.docx', '~$nvenzione.rtf']);
  });

  it('reports case collisions and removes both siblings from the mirrorable set', async () => {
    const dir = await makeTempDir({ 'Readme.md': '1', 'readme.md': '2', 'other.txt': '3', 'Dir/f.txt': 'f', 'dir/g.txt': 'g' });
    const inv = await scanLocal(dir, opts());
    if (await isCaseInsensitive(dir)) {
      // macOS APFS/HFS+ default: the two spellings are the same file/folder, so no collision can exist locally.
      expect(inv.problems.filter((p) => p.kind === 'caseCollision')).toEqual([]);
      expect([...inv.entries.keys()].map((k) => k.toLowerCase()).sort()).toEqual(['dir', 'dir/f.txt', 'dir/g.txt', 'other.txt', 'readme.md']);
      return;
    }
    expect([...inv.entries.keys()]).toEqual(['other.txt']);
    expect(inv.problems.filter((p) => p.kind === 'caseCollision').map((p) => p.relPath).sort()).toEqual(['Dir', 'Readme.md', 'dir', 'readme.md']);
  });

  it('fails loudly on a missing source instead of returning an empty inventory', async () => {
    await expect(scanLocal('/definitely/not/here', opts())).rejects.toBeInstanceOf(ScanError);
    await expect(scanLocal('/definitely/not/here', opts())).rejects.toMatchObject({ code: 'missing' });
  });

  it('fails when the source is a file', async () => {
    const dir = await makeTempDir({ 'f.txt': 'x' });
    await expect(scanLocal(path.join(dir, 'f.txt'), opts())).rejects.toMatchObject({ code: 'notDirectory' });
  });

  it.skipIf(process.getuid?.() === 0)('fails on permission denied (not treated as empty)', async () => {
    const dir = await makeTempDir({ 'locked/secret.txt': 's' });
    await fs.chmod(path.join(dir, 'locked'), 0o000);
    try {
      await expect(scanLocal(dir, opts())).rejects.toMatchObject({ code: 'permissionDenied' });
    } finally {
      await fs.chmod(path.join(dir, 'locked'), 0o755);
    }
  });

  it('enforces the destination path length limit', async () => {
    const long = 'x'.repeat(200);
    const dir = await makeTempDir({ [`${long}/${long}/f.txt`]: 'f' });
    const inv = await scanLocal(dir, scanOptionsFrom(DEFAULT_ENGINE_OPTIONS, 20));
    expect(inv.problems.some((p) => p.kind === 'pathTooLong')).toBe(true);
  });

  it('can be cancelled', async () => {
    const dir = await makeTempDir({ 'a/b/c.txt': 'c' });
    const ac = new AbortController();
    ac.abort();
    await expect(scanLocal(dir, { ...opts(), signal: ac.signal })).rejects.toMatchObject({ code: 'cancelled' });
  });
});

describe('scanLocal: build output and downloaded libraries', () => {
  const derivedOpts = (on = true) => ({ ...scanOptionsFrom({ ...DEFAULT_ENGINE_OPTIONS, skipDerivedFolders: on }, 10) });
  const files = (inv: Awaited<ReturnType<typeof scanLocal>>): string[] => [...inv.entries.values()].filter((e) => e.kind === 'file').map((e) => e.relPath).sort();

  it('leaves out a Python environment whatever its name, and a folder marked as a cache', async () => {
    const dir = await makeTempDir({
      'proj/app.py': 'a',
      'proj/.venv/pyvenv.cfg': 'home = /usr/bin',
      'proj/.venv/lib/site.py': 's',
      'proj/my-env/pyvenv.cfg': 'home = /usr/bin',
      'proj/my-env/bin/activate': 'x',
      'proj/.some_cache/CACHEDIR.TAG': 'Signature: 8a477f597d28d172789f06886806bc55\n# cache',
      'proj/.some_cache/data': 'd',
      'proj/notes/CACHEDIR.TAG': 'my own notes about caches',
      'proj/notes/n.txt': 'n',
    });
    const inv = await scanLocal(dir, derivedOpts());
    expect(files(inv)).toEqual(['proj/app.py', 'proj/notes/CACHEDIR.TAG', 'proj/notes/n.txt']);
    expect(inv.derived.map((d) => `${d.relPath}: ${d.reason}`).sort()).toEqual(['proj/.some_cache: cache', 'proj/.venv: Python environment', 'proj/my-env: Python environment']);
    expect(inv.excluded).toEqual(expect.arrayContaining(['proj/.venv', 'proj/my-env', 'proj/.some_cache']));
    expect(inv.problems).toEqual([]);
  });

  it('leaves out compiled Python and tool caches by name, in any folder', async () => {
    const dir = await makeTempDir({ 'a/__pycache__/m.pyc': 'c', 'a/.pytest_cache/v': 'v', 'a/.dart_tool/x': 'x', 'a/m.py': 'm' });
    expect(files(await scanLocal(dir, derivedOpts()))).toEqual(['a/m.py']);
  });

  it('leaves out a build folder only when Git ignores it and it sits next to a project file', async () => {
    const dir = await makeTempDir({
      // An Electron project: dist is output, build holds the icons and is not ignored.
      'app/.git/HEAD': 'ref: refs/heads/main',
      'app/.gitignore': 'node_modules/\ndist/\nout/\n',
      'app/package.json': '{}',
      'app/src/main.ts': 'm',
      'app/dist/app.dmg': 'big',
      'app/out/main.js': 'js',
      'app/build/icon.png': 'icon',
      // Ignored and named "build", but not next to a project file: hand-made, kept.
      'app/paper/build/make_report.js': 'script',
      'app/paper/report.docx': 'r',
      // No repository: a name is not enough.
      'docs/dist/handout.pdf': 'h',
      'docs/package.json': '{}',
      // A repository that does not ignore its "release" folder.
      'lib/.git/HEAD': 'ref: refs/heads/main',
      'lib/.gitignore': 'tmp/\n',
      'lib/Makefile': 'all:',
      'lib/release/notes.md': 'n',
    });
    await fs.writeFile(path.join(dir, 'app', '.gitignore'), 'node_modules/\ndist/\nout/\nbuild-tmp/\npaper/build/\n');
    const inv = await scanLocal(dir, derivedOpts());
    expect(inv.derived.map((d) => `${d.relPath}: ${d.reason}`).sort()).toEqual(['app/dist: build output ignored by Git', 'app/out: build output ignored by Git']);
    expect(files(inv)).toEqual(
      ['app/.git/HEAD', 'app/.gitignore', 'app/build/icon.png', 'app/package.json', 'app/paper/build/make_report.js', 'app/paper/report.docx', 'app/src/main.ts', 'docs/dist/handout.pdf', 'docs/package.json', 'lib/.git/HEAD', 'lib/.gitignore', 'lib/Makefile', 'lib/release/notes.md'].sort(),
    );
  });

  it('leaves out a cache folder that Git ignores, uses nested .gitignore files, and starts again in a nested repository', async () => {
    const dir = await makeTempDir({
      'sdk/.git/HEAD': 'x',
      'sdk/.gitignore': '/bin/cache/\n',
      'sdk/bin/cache/artifacts/engine.zip': 'e',
      'sdk/bin/tool': 't',
      'sdk/tools/bin/cache/keep.txt': 'k',
      'sdk/pkg/.gitignore': 'build/\n',
      'sdk/pkg/pubspec.yaml': 'name: p',
      'sdk/pkg/build/app.apk': 'apk',
      // The outer repository ignores "dist" everywhere; the inner one has its own rules.
      'outer/.git/HEAD': 'x',
      'outer/.gitignore': 'dist\n',
      'outer/inner/.git/HEAD': 'x',
      'outer/inner/package.json': '{}',
      'outer/inner/dist/kept.js': 'k',
    });
    const inv = await scanLocal(dir, derivedOpts());
    expect(inv.derived.map((d) => d.relPath).sort()).toEqual(['sdk/bin/cache', 'sdk/pkg/build']);
    expect(files(inv)).toEqual(expect.arrayContaining(['sdk/tools/bin/cache/keep.txt', 'outer/inner/dist/kept.js', 'sdk/bin/tool']));
  });

  it('keeps everything when the setting is off, except the excluded names', async () => {
    const dir = await makeTempDir({ 'p/.git/HEAD': 'x', 'p/.gitignore': 'dist\n', 'p/package.json': '{}', 'p/dist/a.js': 'a', 'p/.venv/pyvenv.cfg': 'c', 'p/__pycache__/m.pyc': 'c' });
    const inv = await scanLocal(dir, derivedOpts(false));
    expect(files(inv)).toEqual(['p/.git/HEAD', 'p/.gitignore', 'p/.venv/pyvenv.cfg', 'p/dist/a.js', 'p/package.json']);
    expect(inv.derived).toEqual([]);
  });
});
