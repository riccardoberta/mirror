/**
 * SFTP backend tests against the in-process ssh2 server (tests/sftpServer.ts) — SIMULATED remote
 * machine over the real SFTP protocol. See docs/TESTING.md for the real-machine checklist.
 */
import * as fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SftpBackend, type SftpTarget, probeLongPaths, writeMarker } from '../src/core/backends/sftp.js';
import { SftpConnection, toNativePath, toSftpPath } from '../src/core/backends/sftpConnection.js';
import { HashCache } from '../src/core/hashing.js';
import { runMirror } from '../src/core/mirror.js';
import { DEFAULT_ENGINE_OPTIONS, type EngineOptions, type PairSpec, type RunResult } from '../src/core/types.js';
import { makeTempDir } from './helpers.js';
import { SftpTestServer } from './sftpServer.js';

const ROOT = 'D:\\Backup\\Mirror';
const ROOT_SFTP = toSftpPath(ROOT); // "/D:/Backup/Mirror"

let server: SftpTestServer;
let rootId: string;

function target(server: SftpTestServer, destinationName: string, overrides: Partial<SftpTarget> = {}): SftpTarget {
  return {
    connection: { host: '127.0.0.1', port: server.port, username: 'tester', privateKey: server.clientPrivateKey, hostKeyFingerprint: server.hostKeyFingerprint },
    rootPath: ROOT,
    rootId,
    destinationName,
    hashCommand: 'powershell',
    ...overrides,
  };
}

async function setupRoot(s: SftpTestServer): Promise<string> {
  const c = await SftpConnection.connect({ host: '127.0.0.1', port: s.port, username: 'tester', privateKey: s.clientPrivateKey });
  await c.mkdirp(ROOT_SFTP);
  const marker = await writeMarker(c, ROOT_SFTP);
  await c.close();
  return marker.mirrorRootId;
}

async function pairFor(sourcePath: string, name: string): Promise<PairSpec> {
  await fs.mkdir(server.local(`${ROOT_SFTP}/${name}`), { recursive: true });
  return { id: `p-${name}`, label: name, sourcePath, destinationName: name, target: { kind: 'sftp', destinationName: name } };
}

const hashCache = new HashCache();
function run(pairs: PairSpec[], opts: Partial<EngineOptions> = {}, targetOverrides: Partial<SftpTarget> = {}, signal?: AbortSignal): Promise<RunResult> {
  const options = { ...DEFAULT_ENGINE_OPTIONS, uploadConcurrency: 2, ...opts };
  return runMirror({
    pairs,
    backendFor: async (pair) => new SftpBackend(target(server, pair.destinationName, targetOverrides)),
    options,
    hashCache,
    signal,
  });
}

const dest = (name: string) => `${ROOT_SFTP}/${name}`;
const writes = () => server.ops.filter((o) => o.op === 'OPEN' && o.detail !== 'r' && !/\.mirror-(manifest|destination)\.json/.test(o.path)).length;

beforeEach(async () => {
  server = await SftpTestServer.start();
  rootId = await setupRoot(server);
  // Sentinels outside the destination: a file in the root and a sibling folder.
  await fs.writeFile(server.local(`${ROOT_SFTP}/OUTSIDE.txt`), 'outside');
  await fs.mkdir(server.local(`${ROOT_SFTP}/OtherPair`));
  await fs.writeFile(server.local(`${ROOT_SFTP}/OtherPair/keep.txt`), 'keep');
  await fs.writeFile(server.local('/D:/Backup/elsewhere.txt'), 'elsewhere');
});
afterEach(async () => {
  await server.stop();
});

function sentinelsIntact(): void {
  expect(server.tree(ROOT_SFTP)['OUTSIDE.txt']).toBe('outside');
  expect(server.tree(ROOT_SFTP)['OtherPair/keep.txt']).toBe('keep');
  expect(server.tree('/D:/Backup')['elsewhere.txt']).toBe('elsewhere');
}

describe('path helpers', () => {
  it('converts Windows and POSIX roots', () => {
    expect(toSftpPath('D:\\Backup\\Mirror')).toBe('/D:/Backup/Mirror');
    expect(toSftpPath('D:/Backup/')).toBe('/D:/Backup');
    expect(toSftpPath('/mnt/backup/')).toBe('/mnt/backup');
    expect(toNativePath('/D:/Backup/Mirror/a b/c.txt')).toBe('D:\\Backup\\Mirror\\a b\\c.txt');
    expect(toNativePath('/mnt/backup/x')).toBe('/mnt/backup/x');
    expect(() => toSftpPath('relative/path')).toThrow();
  });
});

describe('SFTP mirror (simulated Windows OpenSSH)', () => {
  it('removes build output and downloaded libraries already at the destination, and keeps the sources', async () => {
    const src = await makeTempDir({
      'app/.git/HEAD': 'ref: refs/heads/main',
      'app/.gitignore': 'dist/\n',
      'app/package.json': '{}',
      'app/src/main.ts': 'm',
      'app/build/icon.png': 'icon',
      'app/dist/app.dmg': 'big',
      'app/.venv/pyvenv.cfg': 'home = /usr/bin',
      'app/.venv/lib/site.py': 's',
      'app/__pycache__/m.pyc': 'c',
    });
    const pair = await pairFor(src, 'Docs');
    // Copied by a version that did not leave them out.
    const first = await run([pair], { skipDerivedFolders: false, excludeNames: ['.DS_Store'] });
    expect(first.outcome, JSON.stringify(first.pairs[0]?.issues)).toBe('completed');
    expect(server.tree(dest('Docs'))).toMatchObject({ 'app/dist/app.dmg': 'big', 'app/.venv/lib/site.py': 's', 'app/__pycache__/m.pyc': 'c' });

    const res = await run([pair]);
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    expect(res.pairs[0]?.counters).toMatchObject({ filesUploaded: 0, filesDeleted: 4 });
    const left = Object.keys(server.tree(dest('Docs'))).filter((k) => !k.startsWith('.mirror-')).sort();
    expect(left).toEqual(['app', 'app/.git', 'app/.git/HEAD', 'app/.gitignore', 'app/build', 'app/build/icon.png', 'app/package.json', 'app/src', 'app/src/main.ts']);
    // The Mac is not touched.
    expect((await fs.readFile(path.join(src, 'app/dist/app.dmg'), 'utf8'))).toBe('big');
    expect((await fs.stat(path.join(src, 'app/.venv/lib/site.py'))).isFile()).toBe(true);
  });

  it('copies names that only OneDrive refuses (".lock", "_vti_"), and still reports Windows device names', async () => {
    const src = await makeTempDir({ 'proj/.venv/.lock': '', 'proj/a_vti_b.txt': 'v', 'ok.txt': 'ok' });
    const pair = await pairFor(src, 'Docs');
    const res = await run([pair]);
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    expect(server.tree(dest('Docs'))).toMatchObject({ 'proj/.venv/.lock': '', 'proj/a_vti_b.txt': 'v', 'ok.txt': 'ok' });

    await fs.writeFile(path.join(src, 'NUL.txt'), 'n');
    const again = await run([pair]);
    expect(again.outcome).toBe('incomplete');
    expect(again.pairs[0]?.issues.filter((i) => i.severity === 'error').map((i) => `${i.code} ${i.relPath}`)).toEqual(['local.invalidName NUL.txt']);
  });

  it('first copy: folders (incl. empty), files, large file, manifest, mtimes; sentinels untouched', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 11, 7);
    const src = await makeTempDir({ 'a.txt': 'A', 'docs/b.txt': 'BB', 'docs/deep/c.txt': 'CCC', empty: null });
    await fs.writeFile(path.join(src, 'big.bin'), big);
    const pair = await pairFor(src, 'Docs');
    const res = await run([pair]);
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    expect(res.pairs[0]?.counters).toMatchObject({ foldersCreated: 3, filesUploaded: 4, filesDeleted: 0 });
    expect(server.tree(dest('Docs'))).toMatchObject({ 'a.txt': 'A', docs: null, 'docs/b.txt': 'BB', 'docs/deep': null, 'docs/deep/c.txt': 'CCC', empty: null });
    expect((await fs.readFile(server.local(`${dest('Docs')}/big.bin`))).equals(big)).toBe(true);
    // mtime preserved (second precision)
    const localM = Math.floor((await fs.stat(path.join(src, 'a.txt'))).mtimeMs / 1000);
    const remoteM = Math.floor((await fs.stat(server.local(`${dest('Docs')}/a.txt`))).mtimeMs / 1000);
    expect(remoteM).toBe(localM);
    const manifest = JSON.parse(await fs.readFile(server.local(`${dest('Docs')}/.mirror-manifest.json`), 'utf8'));
    expect(Object.keys(manifest.files).sort()).toEqual(['a.txt', 'big.bin', 'docs/b.txt', 'docs/deep/c.txt']);
    expect(manifest.files['a.txt'].sha1).toMatch(/^[0-9A-F]{40}$/);
    // no leftover part files
    expect(Object.keys(server.tree(dest('Docs'))).some((k) => k.endsWith('.mirror-part'))).toBe(false);
    sentinelsIntact();
  });

  it('second run: nothing uploaded, no remote hashing needed thanks to the manifest', async () => {
    const src = await makeTempDir({ 'a.txt': 'A', 'docs/b.txt': 'BB', empty: null });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    server.ops.length = 0;
    const res = await run([pair]);
    expect(res.outcome).toBe('completed');
    expect(res.pairs[0]?.counters).toMatchObject({ filesUploaded: 0, filesDeleted: 0, foldersDeleted: 0, unchanged: 2 });
    expect(writes()).toBe(0);
    expect(server.ops.filter((o) => o.op === 'EXEC').length).toBe(0);
  });

  it('update: same-size change detected via hash, re-uploaded atomically', async () => {
    const src = await makeTempDir({ 'same.txt': 'hello', 'changed.txt': 'hello' });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    await fs.writeFile(path.join(src, 'changed.txt'), 'hellp');
    server.ops.length = 0;
    const res = await run([pair]);
    expect(res.outcome).toBe('completed');
    expect(res.pairs[0]?.counters.filesUploaded).toBe(1);
    expect(server.tree(dest('Docs'))).toEqual({ 'same.txt': 'hello', 'changed.txt': 'hellp' });
    // uploaded through a .mirror-part then renamed over the target (unlink + rename on servers without posix-rename)
    expect(server.ops.some((o) => o.op === 'RENAME' && o.path.endsWith('changed.txt.mirror-part'))).toBe(true);
  });

  it('delete: files then folders bottom-up; nothing outside the destination', async () => {
    const src = await makeTempDir({ 'keep.txt': 'k', 'old.txt': 'o', 'dir/sub/x.txt': 'x', 'dir/y.txt': 'y', emptydir: null });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    await fs.rm(path.join(src, 'old.txt'));
    await fs.rm(path.join(src, 'dir'), { recursive: true });
    await fs.rmdir(path.join(src, 'emptydir'));
    const res = await run([pair]);
    expect(res.outcome).toBe('completed');
    expect(res.pairs[0]?.counters).toMatchObject({ filesDeleted: 3, foldersDeleted: 3 });
    expect(server.tree(dest('Docs'))).toEqual({ 'keep.txt': 'k' });
    sentinelsIntact();
  });

  it('rename/move uses RENAME without re-uploading', async () => {
    const src = await makeTempDir({ 'report.pdf': 'PDF-UNIQUE-CONTENT', 'notes.txt': 'n' });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    await fs.mkdir(path.join(src, 'archive/2023'), { recursive: true });
    await fs.rename(path.join(src, 'report.pdf'), path.join(src, 'archive/2023/final.pdf'));
    server.ops.length = 0;
    const res = await run([pair]);
    expect(res.outcome).toBe('completed');
    expect(res.pairs[0]?.counters).toMatchObject({ moves: 1, filesUploaded: 0, filesDeleted: 0, foldersCreated: 2 });
    expect(writes()).toBe(0);
    expect(server.tree(dest('Docs'))).toEqual({ archive: null, 'archive/2023': null, 'archive/2023/final.pdf': 'PDF-UNIQUE-CONTENT', 'notes.txt': 'n' });
  });

  it('adopts an existing identical backup without manifest by hashing remotely (no re-upload)', async () => {
    const src = await makeTempDir({ 'a.txt': 'alpha', 'b.txt': 'beta!' });
    const pair = await pairFor(src, 'Docs');
    await fs.writeFile(server.local(`${dest('Docs')}/a.txt`), 'alpha');
    await fs.writeFile(server.local(`${dest('Docs')}/b.txt`), 'BETA!'); // same size, different content
    const res = await run([pair]);
    expect(res.outcome).toBe('completed');
    expect(res.pairs[0]?.counters).toMatchObject({ filesUploaded: 1, unchanged: 1 });
    expect(server.ops.filter((o) => o.op === 'EXEC').length).toBeGreaterThan(0);
    expect(server.tree(dest('Docs'))).toEqual({ 'a.txt': 'alpha', 'b.txt': 'beta!' });
  });

  it('remote edits are reverted and remote extras removed (Mac authoritative)', async () => {
    const src = await makeTempDir({ 'a.txt': 'local' });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    await fs.writeFile(server.local(`${dest('Docs')}/a.txt`), 'edited remotely');
    await fs.writeFile(server.local(`${dest('Docs')}/extra.txt`), 'extra');
    const res = await run([pair]);
    expect(res.outcome).toBe('completed');
    expect(server.tree(dest('Docs'))).toEqual({ 'a.txt': 'local' });
  });
});

describe('SFTP safety boundaries', () => {
  it('missing marker (disk not mounted / wrong folder) aborts without changes', async () => {
    const src = await makeTempDir({ 'a.txt': 'A' });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    await fs.rm(server.local(`${ROOT_SFTP}/.mirror-destination.json`));
    await fs.rm(path.join(src, 'a.txt'));
    const res = await run([pair]);
    expect(res.pairs[0]?.outcome).toBe('aborted');
    expect(res.pairs[0]?.issues[0]?.code).toBe('destination.markerMissing');
    expect(server.tree(dest('Docs'))).toEqual({ 'a.txt': 'A' });
  });

  it('marker with a different id aborts', async () => {
    const src = await makeTempDir({ 'a.txt': 'A' });
    const pair = await pairFor(src, 'Docs');
    const res = await run([pair], {}, { rootId: 'another-root-id' });
    expect(res.pairs[0]?.outcome).toBe('aborted');
    expect(res.pairs[0]?.issues[0]?.code).toBe('destination.markerMismatch');
    expect(server.tree(dest('Docs'))).toEqual({});
  });

  it('missing root folder (disk unplugged) aborts', async () => {
    const src = await makeTempDir({ 'a.txt': 'A' });
    const pair = await pairFor(src, 'Docs');
    await fs.rename(server.local(ROOT_SFTP), server.local('/D:/Backup/Mirror-unplugged'));
    const res = await run([pair]);
    expect(res.pairs[0]?.outcome).toBe('aborted');
    expect(res.pairs[0]?.issues[0]?.code).toBe('destination.rootMissing');
  });

  it('destination folder removed on the remote machine aborts the pair', async () => {
    const src = await makeTempDir({ 'a.txt': 'A' });
    const pair = await pairFor(src, 'Docs');
    await fs.rmdir(server.local(dest('Docs')));
    const res = await run([pair]);
    expect(res.pairs[0]?.outcome).toBe('aborted');
    expect(res.pairs[0]?.issues[0]?.code).toBe('destination.missing');
  });

  it('a remote file modified after the inventory is not deleted (size+mtime precondition)', async () => {
    const src = await makeTempDir({ 'a.txt': 'A', 'gone.txt': 'g' });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    await fs.rm(path.join(src, 'gone.txt'));
    const remoteGone = server.local(`${dest('Docs')}/gone.txt`);
    server.onOp = (op, p) => {
      if (op === 'STAT' && p.endsWith('gone.txt') && server.ops.filter((o) => o.op === 'OPENDIR').length > 0) {
        // Edited remotely right before Mirror checks and deletes it.
        fsSync.writeFileSync(remoteGone, 'edited on the remote machine');
        const t = new Date(Date.now() - 3600_000);
        fsSync.utimesSync(remoteGone, t, t);
        server.onOp = undefined;
      }
    };
    const res = await run([pair]);
    expect(res.outcome).toBe('incomplete');
    expect(res.pairs[0]?.issues.some((i) => i.code === 'remote.changed')).toBe(true);
    expect((await fs.readFile(remoteGone)).toString()).toBe('edited on the remote machine');
  });

  it('a folder that received new remote content is not deleted', async () => {
    const src = await makeTempDir({ 'keep.txt': 'k', 'dir/x.txt': 'x' });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    await fs.rm(path.join(src, 'dir'), { recursive: true });
    server.onOp = (op, p) => {
      if (op === 'REMOVE' && p.endsWith('dir/x.txt')) {
        fsSync.writeFileSync(server.local(`${dest('Docs')}/dir/added.txt`), 'web');
      }
    };
    const res = await run([pair]);
    expect(res.pairs[0]?.issues.some((i) => i.code === 'remote.folderNotEmpty')).toBe(true);
    expect(server.tree(dest('Docs'))).toEqual({ 'keep.txt': 'k', dir: null, 'dir/added.txt': 'web' });
  });

  it('interrupted upload leaves a .mirror-part file; the next run resumes from it and verifies the hash', async () => {
    const big = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 13) & 0xff;
    const src = await makeTempDir({ 'small.txt': 's' });
    await fs.writeFile(path.join(src, 'big.bin'), big);
    const pair = await pairFor(src, 'Docs');
    let writesSeen = 0;
    server.onOp = (op, _p, _d, conn) => {
      if (op === 'WRITE' && ++writesSeen === 3) conn.end(); // drop the connection mid-transfer
    };
    const res1 = await run([pair]);
    expect(res1.outcome).toBe('incomplete');
    expect(res1.pairs[0]?.deletionsExecuted).toBe(false);
    server.onOp = undefined;
    const partSize = (await fs.stat(server.local(`${dest('Docs')}/big.bin.mirror-part`))).size;
    expect(partSize).toBeGreaterThan(0);
    expect(partSize).toBeLessThan(big.length);

    server.ops.length = 0;
    const res2 = await run([pair]);
    expect(res2.outcome, JSON.stringify(res2.pairs[0]?.issues)).toBe('completed');
    expect(server.ops.some((o) => o.op === 'OPEN' && o.path.endsWith('big.bin.mirror-part') && o.detail === 'r+')).toBe(true);
    expect((await fs.readFile(server.local(`${dest('Docs')}/big.bin`))).equals(big)).toBe(true);
    expect(Object.keys(server.tree(dest('Docs'))).some((k) => k.endsWith('.mirror-part'))).toBe(false);
  });

  it('without a working hash tool the run completes with a warning and compares by size only', async () => {
    const src = await makeTempDir({ 'a.txt': 'alpha' });
    const pair = await pairFor(src, 'Docs');
    server.hashToolBroken = true;
    const res = await run([pair]);
    expect(res.outcome).toBe('completedWithWarnings');
    expect(res.pairs[0]?.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['remote.hashingUnavailable', 'verify.noHash']));
    expect(server.tree(dest('Docs'))).toEqual({ 'a.txt': 'alpha' });
    // Same-size file cannot be verified → re-uploaded, with a warning, never silently skipped.
    const res2 = await run([pair]);
    expect(res2.pairs[0]?.counters.filesUploaded).toBe(1);
    expect(res2.pairs[0]?.issues.some((i) => i.code === 'remote.noHash')).toBe(true);
  });

  it('host key mismatch and authentication failure abort before any change', async () => {
    const src = await makeTempDir({ 'a.txt': 'A' });
    const pair = await pairFor(src, 'Docs');
    const bad = await run([pair], {}, { connection: { host: '127.0.0.1', port: server.port, username: 'tester', privateKey: server.clientPrivateKey, hostKeyFingerprint: 'SHA256:not-the-right-one' } });
    expect(bad.pairs[0]?.outcome).toBe('aborted');
    expect(bad.pairs[0]?.issues[0]?.code).toBe('destination.hostKeyMismatch');
    server.rejectAuth = true;
    const auth = await run([pair]);
    expect(auth.pairs[0]?.outcome).toBe('aborted');
    expect(auth.pairs[0]?.issues[0]?.code).toBe('destination.unreachable');
    expect(auth.pairs[0]?.issues[0]?.message).toMatch(/Authentication failed/);
    expect(server.tree(dest('Docs'))).toEqual({});
  });

  it('reports the host fingerprint on first connection (trust on first use)', async () => {
    const b = new SftpBackend(target(server, 'Docs', { connection: { host: '127.0.0.1', port: server.port, username: 'tester', privateKey: server.clientPrivateKey } }));
    await fs.mkdir(server.local(dest('Docs')), { recursive: true });
    await b.verifyDestination();
    expect(b.hostKeyFingerprint).toBe(server.hostKeyFingerprint);
    await b.close();
  });

  it('cancellation stops the run and skips deletions', async () => {
    const src = await makeTempDir({ 'a.txt': 'A', 'old.txt': 'o' });
    const pair = await pairFor(src, 'Docs');
    await run([pair]);
    await fs.rm(path.join(src, 'old.txt'));
    await fs.writeFile(path.join(src, 'a.txt'), 'A2');
    const ac = new AbortController();
    server.onOp = (op) => {
      if (op === 'WRITE') ac.abort();
    };
    const res = await run([pair], {}, {}, ac.signal);
    expect(res.outcome).toBe('cancelled');
    expect(server.tree(dest('Docs'))['old.txt']).toBe('o');
  });
});

describe('long paths and forbidden characters (simulated Windows OpenSSH)', () => {
  // Destination path "D:\\Backup\\Mirror\\Docs\\<120>\\<120>\\report.txt": 274 characters, over the classic limit of 260.
  const LONG_DIR = `${'x'.repeat(120)}/${'y'.repeat(120)}`;
  const longTree = () => makeTempDir({ 'a.txt': 'A', [`${LONG_DIR}/report.txt`]: 'long', [`${LONG_DIR}/short.txt`]: 's' });
  const probeFolders = () => server.ops.filter((o) => o.op === 'MKDIR' && /\.mirror-probe-/.test(o.path)).length;
  const probeLeftovers = () => fsSync.readdirSync(server.local(ROOT_SFTP)).filter((n) => n.startsWith('.mirror-probe-'));

  it('mirrors paths over 260 characters when the remote machine accepts them, verifying their hash', async () => {
    const src = await longTree();
    const pair = await pairFor(src, 'Docs');
    const res = await run([pair]);
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    expect(res.pairs[0]?.counters).toMatchObject({ filesUploaded: 3, failed: 0 });
    expect(toNativePath(`${dest('Docs')}/${LONG_DIR}/report.txt`).length).toBeGreaterThan(260);
    expect(server.tree(dest('Docs'))).toMatchObject({ 'a.txt': 'A', [`${LONG_DIR}/report.txt`]: 'long', [`${LONG_DIR}/short.txt`]: 's' });
    const manifest = JSON.parse(await fs.readFile(server.local(`${dest('Docs')}/.mirror-manifest.json`), 'utf8'));
    expect(manifest.files[`${LONG_DIR}/report.txt`].sha1).toMatch(/^[0-9A-F]{40}$/);
    // The test folder used to check the machine is gone, and nothing else in the root was touched.
    expect(probeFolders()).toBeGreaterThan(0);
    expect(probeLeftovers()).toEqual([]);
    sentinelsIntact();

    // Second run: everything is recognised as unchanged, and the machine is not checked again.
    const before = probeFolders();
    const again = await run([pair]);
    expect(again.outcome).toBe('completed');
    expect(again.pairs[0]?.counters).toMatchObject({ filesUploaded: 0, unchanged: 3 });
    expect(probeFolders()).toBe(before);
  });

  it('does not test the remote machine when no path needs it', async () => {
    const src = await makeTempDir({ 'a.txt': 'A', 'docs/b.txt': 'BB' });
    const res = await run([await pairFor(src, 'Docs')]);
    expect(res.outcome).toBe('completed');
    expect(probeFolders()).toBe(0);
  });

  it('a machine that refuses long paths: those items are reported with the reason, the rest is mirrored', async () => {
    server.maxPath = 260;
    const src = await longTree();
    const pair = await pairFor(src, 'Docs');
    const res = await run([pair]);
    expect(res.outcome).toBe('incomplete');
    const tooLong = res.pairs[0]!.issues.filter((i) => i.code === 'local.pathTooLong');
    // The second folder level is the first item over the limit; nothing below it is attempted.
    expect(tooLong.map((i) => i.relPath)).toEqual([LONG_DIR]);
    expect(tooLong[0]?.message).toBe('path exceeds 240 characters at the destination — not mirrored; any item at this path at the destination is left untouched');
    // The reason is given once for the pair, in the server's own words and without the test path.
    const why = res.pairs[0]!.issues.filter((i) => i.code === 'destination.pathLimit');
    expect(why.map((i) => i.message)).toEqual([
      '1 item(s) have a path longer than 240 characters at the destination and were not mirrored: the remote Windows machine did not accept a longer test path: ' +
        'the SSH server refused a path of 331 characters ("The filename or extension is too long"). Enable long paths on it (see docs/REMOTE_DISK_SFTP.md)',
    ]);
    expect(res.pairs[0]!.issues[0]?.code).toBe('destination.pathLimit');
    expect(server.tree(dest('Docs'))).toEqual({ 'a.txt': 'A', ['x'.repeat(120)]: null });
    expect(probeLeftovers()).toEqual([]);
    sentinelsIntact();

    // Once long paths are enabled on the machine, the next run mirrors the missing items.
    server.maxPath = undefined;
    const fixed = await run([pair]);
    expect(fixed.outcome, JSON.stringify(fixed.pairs[0]?.issues)).toBe('completed');
    expect(server.tree(dest('Docs'))).toMatchObject({ [`${LONG_DIR}/report.txt`]: 'long' });
  });

  it('a machine that stores long paths but cannot hash them keeps the classic limit', async () => {
    server.hashMaxPath = 260;
    const src = await longTree();
    const res = await run([await pairFor(src, 'Docs')]);
    expect(res.outcome).toBe('incomplete');
    expect(res.pairs[0]!.issues.find((i) => i.code === 'destination.pathLimit')?.message).toMatch(/hash command cannot read them/);
    expect(res.pairs[0]!.issues.find((i) => i.code === 'local.pathTooLong')?.message).not.toMatch(/hash command/);
    expect(server.tree(dest('Docs'))).toEqual({ 'a.txt': 'A', ['x'.repeat(120)]: null });
    expect(probeLeftovers()).toEqual([]);
  });

  it('probeLongPaths reports support, cleans up after itself and never throws for a refusal', async () => {
    const c = await SftpConnection.connect({ host: '127.0.0.1', port: server.port, username: 'tester', privateKey: server.clientPrivateKey });
    try {
      expect(await probeLongPaths(c, ROOT_SFTP, 'powershell')).toEqual({ ok: true });
      server.maxPath = 260;
      const refused = await probeLongPaths(c, ROOT_SFTP, 'powershell');
      expect(refused.ok).toBe(false);
      expect(refused.reason).toMatch(/^the SSH server refused a path of \d+ characters \("The filename or extension is too long"\)$/);
      server.maxPath = undefined;
      // A hash command that does not work at all is a separate problem: storage of long paths is fine.
      server.hashToolBroken = true;
      expect(await probeLongPaths(c, ROOT_SFTP, 'powershell')).toEqual({ ok: true });
      expect(probeLeftovers()).toEqual([]);
    } finally {
      await c.close();
    }
  });

  it('stores names with forbidden characters under substituted names and recognises them on the next run', async () => {
    const src = await makeTempDir({ 'Gestione Domande | Servizi Online.webloc': 'link', 'Docs [2018]/LETTERE PER L?ESTRAZIONE.pdf': 'pdf', 'Tesi/~$missione.doc': 'lock', 'Tesi/missione.doc': 'doc' });
    const pair = await pairFor(src, 'Docs');
    const res = await run([pair]);
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    expect(server.tree(dest('Docs'))).toEqual({
      'Docs [2018]': null,
      'Docs [2018]/LETTERE PER L？ESTRAZIONE.pdf': 'pdf',
      'Gestione Domande ｜ Servizi Online.webloc': 'link',
      Tesi: null,
      'Tesi/missione.doc': 'doc',
    });
    const before = writes();
    const again = await run([pair]);
    expect(again.outcome).toBe('completed');
    expect(again.pairs[0]?.counters).toMatchObject({ filesUploaded: 0, filesDeleted: 0, unchanged: 3 });
    expect(writes()).toBe(before);
  });
});

describe('speed: connections, requests per file, progress saved during the run', () => {
  const numbered = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i % 4}/f${i}.txt`, `content of file ${i}`]));
  const manifestOf = (name: string): Record<string, { size: number; mtime: number; sha1: string }> => {
    try {
      return JSON.parse(fsSync.readFileSync(server.local(`${dest(name)}/.mirror-manifest.json`), 'utf8')).files;
    } catch {
      return {};
    }
  };

  it('uploads over one SSH connection per parallel upload', async () => {
    const tree = numbered(40);
    const pair = await pairFor(await makeTempDir(tree), 'Docs');
    const before = server.connections;
    const res = await run([pair], { uploadConcurrency: 3 }, { connections: 3 });
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    expect(server.connections - before).toBe(3);
    expect(server.tree(dest('Docs'))).toMatchObject(tree);
    expect(Object.keys(manifestOf('Docs'))).toHaveLength(40);

    // A single connection stays the default.
    const pair2 = await pairFor(await makeTempDir(tree), 'Single');
    const before2 = server.connections;
    expect((await run([pair2], { uploadConcurrency: 3 })).outcome).toBe('completed');
    expect(server.connections - before2).toBe(1);
  });

  it('is faster with several connections on a machine that answers each connection one request at a time', async () => {
    server.requestDelayMs = 5;
    const tree = numbered(48);
    const timed = async (name: string, connections: number): Promise<number> => {
      const pair = await pairFor(await makeTempDir(tree), name);
      const t = Date.now();
      const res = await run([pair], { uploadConcurrency: connections }, { connections });
      expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
      return Date.now() - t;
    };
    const one = await timed('One', 1);
    const four = await timed('Four', 4);
    expect(four).toBeLessThan(one * 0.6);
  }, 30_000);

  it('carries on with fewer connections, and says so, when the machine does not accept more', async () => {
    const tree = numbered(12);
    const pair = await pairFor(await makeTempDir(tree), 'Docs');
    // The first connection is open by the time the destination is listed; the next ones are refused.
    server.onOp = (op) => {
      if (op === 'OPENDIR') server.rejectAuth = true;
    };
    const res = await run([pair], { uploadConcurrency: 3 }, { connections: 3 });
    expect(res.outcome).toBe('completedWithWarnings');
    expect(res.pairs[0]?.issues.map((i) => i.code)).toEqual(['remote.fewerConnections']);
    expect(res.pairs[0]?.issues[0]?.message).toMatch(/did not accept connection number 2 .*continued on 1 connection/);
    expect(server.tree(dest('Docs'))).toMatchObject(tree);
  });

  it('a new file costs no lookup for a partial upload, no removal before the rename and no read-back of its time', async () => {
    const src = await makeTempDir(numbered(8));
    const pair = await pairFor(src, 'Docs');
    expect((await run([pair])).outcome).toBe('completed');
    const onFiles = (op: string) => server.ops.filter((o) => o.op === op && /\.txt(\.mirror-part)?$/.test(o.path));
    expect(onFiles('STAT').filter((o) => o.path.endsWith('.mirror-part'))).toEqual([]);
    expect(onFiles('REMOVE')).toEqual([]);
    // Two files of the batch are read back, to check that the machine keeps the times it is given.
    expect(onFiles('STAT').length).toBeLessThanOrEqual(2);
    expect(Object.keys(manifestOf('Docs'))).toHaveLength(8);

    // Nothing to do, and nothing to hash again, on the next run.
    const execs = server.ops.filter((o) => o.op === 'EXEC').length;
    const again = await run([pair]);
    expect(again.pairs[0]?.counters).toMatchObject({ filesUploaded: 0, unchanged: 8 });
    expect(server.ops.filter((o) => o.op === 'EXEC').length).toBe(execs);

    // A file that is already there is still replaced.
    await fs.writeFile(path.join(src, 'd1/f1.txt'), 'a different and longer content');
    const changed = await run([pair]);
    expect(changed.outcome).toBe('completed');
    expect(changed.pairs[0]?.counters).toMatchObject({ filesUploaded: 1, unchanged: 7 });
    expect(server.tree(dest('Docs'))['d1/f1.txt']).toBe('a different and longer content');
  });

  it('records the time the volume really stored when it does not keep times exactly (FAT)', async () => {
    server.mtimeRounding = 2;
    const src = await makeTempDir({ 'even.txt': 'even', 'odd.txt': 'odd' });
    await fs.utimes(path.join(src, 'even.txt'), 1_700_000_000, 1_700_000_000);
    await fs.utimes(path.join(src, 'odd.txt'), 1_700_000_001, 1_700_000_001);
    const pair = await pairFor(src, 'Docs');
    expect((await run([pair])).outcome).toBe('completed');
    expect(manifestOf('Docs')['odd.txt']?.mtime).toBe(1_700_000_000);
    expect(manifestOf('Docs')['even.txt']?.mtime).toBe(1_700_000_000);
    const execs = server.ops.filter((o) => o.op === 'EXEC').length;
    expect((await run([pair])).pairs[0]?.counters).toMatchObject({ filesUploaded: 0, unchanged: 2 });
    expect(server.ops.filter((o) => o.op === 'EXEC').length).toBe(execs);
  });

  it('verifies in batches and saves its progress during the run, not only at the end', async () => {
    const pair = await pairFor(await makeTempDir(numbered(6)), 'Docs');
    // What the destination has on record each time the upload of a file starts.
    const recorded: number[] = [];
    server.onOp = (op, p) => {
      if (op === 'OPEN' && /f\d\.txt\.mirror-part$/.test(p)) recorded.push(Object.keys(manifestOf('Docs')).length);
    };
    let hostSaves = 0;
    const res = await runMirror({
      pairs: [pair],
      backendFor: async (p) => new SftpBackend(target(server, p.destinationName)),
      options: { ...DEFAULT_ENGINE_OPTIONS, uploadConcurrency: 1, verifyBatchFiles: 2, checkpointIntervalMs: 0 },
      hashCache: new HashCache(),
      onCheckpoint: async () => {
        hostSaves++;
      },
    });
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    expect(recorded).toEqual([0, 0, 2, 2, 4, 4]);
    expect(hostSaves).toBe(3);
    expect(Object.keys(manifestOf('Docs'))).toHaveLength(6);
  });

  it('with the default interval a short run saves its progress once, at the end', async () => {
    const pair = await pairFor(await makeTempDir(numbered(6)), 'Docs');
    expect((await run([pair], { verifyBatchFiles: 2 })).outcome).toBe('completed');
    expect(server.ops.filter((o) => o.op === 'OPEN' && o.path.endsWith('.mirror-manifest.json.mirror-part'))).toHaveLength(1);
  });

  it('reads back a manifest of more than 50 MB (a destination with hundreds of thousands of files)', async () => {
    const pair = await pairFor(await makeTempDir({ 'a.txt': 'A' }), 'Docs');
    const files: Record<string, unknown> = {};
    for (let i = 0; i < 330_000; i++) files[`a folder with a long enough name/number ${i}/and a file name that is not short either ${i}.dat`] = { size: i, mtime: 1_700_000_000 + i, sha1: 'A'.repeat(40) };
    const file = server.local(`${dest('Docs')}/.mirror-manifest.json`);
    await fs.writeFile(file, JSON.stringify({ version: 1, files }));
    expect((await fs.stat(file)).size).toBeGreaterThan(50 * 1024 * 1024);
    const res = await run([pair]);
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    // Rows of files that are no longer there are dropped.
    expect(Object.keys(manifestOf('Docs'))).toEqual(['a.txt']);
  }, 60_000);

  it('node_modules folders are not mirrored, and copies made by earlier runs are removed', async () => {
    const pair = await pairFor(await makeTempDir({ 'app/index.js': 'app', 'app/node_modules/lib/index.js': 'lib', 'node_modules/top.js': 'top' }), 'Docs');
    expect((await run([pair], { excludeNames: [] })).pairs[0]?.counters).toMatchObject({ filesUploaded: 3 });
    const res = await run([pair]);
    expect(res.outcome, JSON.stringify(res.pairs[0]?.issues)).toBe('completed');
    expect(res.pairs[0]?.counters).toMatchObject({ filesUploaded: 0, filesDeleted: 2, foldersDeleted: 3, unchanged: 1 });
    expect(server.tree(dest('Docs'))).toEqual({ app: null, 'app/index.js': 'app' });
  });
});
