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
