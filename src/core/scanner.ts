import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type { EngineOptions, LocalEntry, LocalInventory, LocalProblem } from './types.js';
import { RESERVED_NAMES } from './backend.js';
import { isIgnoredFolder, parseGitIgnore, type GitContext } from './gitIgnore.js';
import { collisionKey, isOfficeLockFile, joinRel, toDestinationName, validateName, type NameRules } from './names.js';

export class ScanError extends Error {
  constructor(
    message: string,
    public readonly code: 'missing' | 'notDirectory' | 'permissionDenied' | 'ioError' | 'cancelled',
    public readonly relPath?: string,
  ) {
    super(message);
    this.name = 'ScanError';
  }
}

export interface ScanOptions {
  excludeNames: Set<string>;
  excludePrefixes: string[];
  /** Length of the destination path prefix (e.g. "/Mirror/Documents" or "D:\Backup\Documents"), to enforce maxPathLength. */
  destinationPrefixLength: number;
  maxPathLength: number;
  /** Name rules of the destination; OneDrive's when omitted. */
  nameRules?: NameRules;
  /** Leave out the folders that tools make again: see `derivedFolderReason`. */
  skipDerivedFolders?: boolean;
  signal?: AbortSignal;
  onProgress?: (filesSeen: number, dirsSeen: number) => void;
}

export function scanOptionsFrom(opts: EngineOptions, destinationPrefixLength: number, signal?: AbortSignal): ScanOptions {
  return {
    excludeNames: new Set(opts.excludeNames),
    excludePrefixes: opts.excludePrefixes,
    destinationPrefixLength,
    maxPathLength: opts.maxPathLength,
    skipDerivedFolders: opts.skipDerivedFolders,
    signal,
  };
}

/**
 * Names that build tools and package managers commonly give to what they make or download, and
 * that people also give to folders of their own. A name is never enough: such a folder is left out
 * only when the `.gitignore` of its repository ignores it (the project itself says it is not part of
 * its sources) and it sits next to the file that describes the project (`PROJECT_FILES`), which is
 * where tools put their output. A hand-made "build" folder deeper in the project is kept.
 */
export const OUTPUT_FOLDER_NAMES = new Set(['dist', 'build', 'out', 'release', 'target', 'bin', 'obj', 'coverage', 'vendor', 'Pods', 'Debug', 'Release', '.build', '_build']);

/** Cache folders: for these, being ignored by Git is enough. */
export const CACHE_FOLDER_NAMES = new Set(['cache', '.cache']);

/** Files that describe a project to its build tool or package manager. */
const PROJECT_FILES = new Set([
  'package.json', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'settings.gradle', 'settings.gradle.kts', 'pubspec.yaml', 'CMakeLists.txt', 'Makefile', 'go.mod', 'composer.json', 'Gemfile', 'Package.swift', 'Podfile',
]);
const PROJECT_FILE_SUFFIXES = ['.spec', '.xcodeproj', '.xcworkspace', '.sln', '.csproj'];

function isProjectFile(name: string): boolean {
  return PROJECT_FILES.has(name) || PROJECT_FILE_SUFFIXES.some((s) => name.endsWith(s));
}

/** First line of a CACHEDIR.TAG file (https://bford.info/cachedir/): the folder holds only a cache. */
const CACHEDIR_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';

async function startsWith(file: string, text: string): Promise<boolean> {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const buf = Buffer.alloc(Buffer.byteLength(text));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return bytesRead === buf.length && buf.toString('utf8') === text;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readRules(file: string): Promise<ReturnType<typeof parseGitIgnore>> {
  try {
    return parseGitIgnore(await fs.readFile(file, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Why a folder is one that a tool makes again, or undefined when it is not:
 *  - a Python virtual environment (it holds `pyvenv.cfg`), whatever its name;
 *  - a cache folder marked as such by the tool that owns it (`CACHEDIR.TAG`);
 *  - a folder named like a cache that the `.gitignore` of its repository ignores;
 *  - a folder named like build output, ignored in the same way, next to a project file.
 */
async function derivedFolderReason(abs: string, name: string, srcRel: string, git: GitContext | undefined, inProject: boolean): Promise<string | undefined> {
  if (await fs.access(path.join(abs, 'pyvenv.cfg')).then(() => true, () => false)) return 'Python environment';
  if (await startsWith(path.join(abs, 'CACHEDIR.TAG'), CACHEDIR_SIGNATURE)) return 'cache';
  if (git && CACHE_FOLDER_NAMES.has(name) && isIgnoredFolder(git, srcRel)) return 'cache ignored by Git';
  if (git && inProject && OUTPUT_FOLDER_NAMES.has(name) && isIgnoredFolder(git, srcRel)) return 'build output ignored by Git';
  return undefined;
}

/**
 * Builds a complete inventory of a source folder.
 *
 * Strictness is deliberate: any failure to enumerate a directory throws a ScanError and the
 * caller must abort the pair. A partial listing must never be mistaken for "the files are gone".
 * Problems with individual items (symlinks, invalid names, …) do not abort the scan but are
 * returned so that the planner can protect the corresponding remote paths and report them.
 *
 * Entries are keyed by their path at the destination: characters the destination cannot store
 * (`" * : < > ? \ |`) are substituted by look-alikes, and `sourceRelPath` keeps the path on disk.
 */
export async function scanLocal(rootPath: string, options: ScanOptions): Promise<LocalInventory> {
  const { signal } = options;
  let rootStat;
  try {
    rootStat = await fs.stat(rootPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ScanError(`Source folder not found: ${rootPath}`, 'missing');
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ScanError(`Permission denied reading source folder: ${rootPath}`, 'permissionDenied');
    }
    throw new ScanError(`Cannot access source folder ${rootPath}: ${String(err)}`, 'ioError');
  }
  if (!rootStat.isDirectory()) throw new ScanError(`Source is not a folder: ${rootPath}`, 'notDirectory');

  // Readability probe: an unreadable root must abort, not look empty.
  try {
    await fs.access(rootPath, fs.constants.R_OK | fs.constants.X_OK);
  } catch {
    throw new ScanError(`Permission denied reading source folder: ${rootPath}`, 'permissionDenied');
  }

  const inventory: LocalInventory = {
    rootPath,
    entries: new Map(),
    problems: [],
    excluded: [],
    derived: [],
    scannedAt: Date.now(),
  };
  let filesSeen = 0;
  let dirsSeen = 0;

  // dirRel: path at the destination (substituted names); dirSrcRel: path on disk.
  // git: the .gitignore files in effect in this folder, when it is inside a Git repository.
  const walk = async (dirAbs: string, dirRel: string, dirSrcRel: string, git?: GitContext): Promise<void> => {
    if (signal?.aborted) throw new ScanError('Scan cancelled', 'cancelled');
    let dirents: Dirent[];
    try {
      dirents = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const kind = code === 'EACCES' || code === 'EPERM' ? 'permissionDenied' : 'ioError';
      throw new ScanError(`Cannot list folder "${dirRel || '.'}": ${code ?? String(err)}`, kind, dirRel);
    }

    if (options.skipDerivedFolders) {
      // A repository starts where there is a ".git" (a folder, or a file in a submodule or worktree):
      // the rules of an enclosing repository stop there.
      if (dirents.some((d) => d.name === '.git')) {
        git = { layers: [{ base: dirSrcRel, rules: await readRules(path.join(dirAbs, '.git', 'info', 'exclude')) }], ignored: false };
      }
      if (git && !git.ignored && dirents.some((d) => d.name === '.gitignore' && d.isFile())) {
        git = { ...git, layers: [...git.layers, { base: dirSrcRel, rules: await readRules(path.join(dirAbs, '.gitignore')) }] };
      }
    }

    const inProject = options.skipDerivedFolders === true && dirents.some((d) => isProjectFile(d.name));

    const keys = new Map<string, string>(); // collisionKey of the destination name -> first name on disk
    const collided = new Set<string>(); // names on disk

    for (const d of dirents) {
      const name = d.name;
      const srcRel = joinRel(dirSrcRel, name);

      // Office lock files ("~$report.docx") are temporary and belong to the application that has
      // the document open: always skipped, like the configured exclusions.
      if (RESERVED_NAMES.has(name) || options.excludeNames.has(name) || options.excludePrefixes.some((p) => name.startsWith(p)) || (isOfficeLockFile(name) && d.isFile())) {
        inventory.excluded.push(srcRel);
        continue;
      }
      if (options.skipDerivedFolders && d.isDirectory()) {
        const reason = await derivedFolderReason(path.join(dirAbs, name), name, srcRel, git, inProject);
        if (reason) {
          inventory.excluded.push(srcRel);
          inventory.derived.push({ relPath: srcRel, reason });
          continue;
        }
      }

      const destName = toDestinationName(name);
      const rel = joinRel(dirRel, destName);
      // Where the item is on disk, when that differs from where it goes at the destination.
      const src = srcRel === rel ? {} : { sourceRelPath: srcRel };

      // Sibling collision detection (case / Unicode normalization / substituted characters).
      const key = collisionKey(destName);
      const first = keys.get(key);
      if (first !== undefined) {
        collided.add(first);
        collided.add(name);
      } else {
        keys.set(key, name);
      }

      let st;
      try {
        st = await fs.lstat(path.join(dirAbs, name));
      } catch (err) {
        inventory.problems.push({ kind: 'unreadable', relPath: rel, ...src, detail: `lstat failed: ${(err as NodeJS.ErrnoException).code ?? String(err)}` });
        continue;
      }

      if (st.isSymbolicLink()) {
        inventory.problems.push({ kind: 'symlink', relPath: rel, ...src, detail: 'symbolic link: links are not followed' });
        continue;
      }
      if (!st.isFile() && !st.isDirectory()) {
        inventory.problems.push({ kind: 'special', relPath: rel, ...src, detail: 'not a regular file or folder (socket, pipe or device)' });
        continue;
      }

      if (st.isFile() && /^\..+\.icloud$/.test(name)) {
        inventory.problems.push({ kind: 'cloudPlaceholder', relPath: rel, ...src, detail: 'cloud-only placeholder; download the file locally first' });
        continue;
      }

      const v = name.endsWith('.mirror-part') ? { ok: false, reason: 'suffix ".mirror-part" is reserved by Mirror' } : validateName(destName, options.nameRules);
      if (!v.ok) {
        inventory.problems.push({ kind: 'invalidName', relPath: rel, ...src, detail: v.reason ?? 'invalid name' });
        // A folder with an invalid name cannot exist remotely; do not descend.
        continue;
      }

      if (options.destinationPrefixLength + 1 + rel.length > options.maxPathLength) {
        inventory.problems.push({ kind: 'pathTooLong', relPath: rel, ...src, detail: `path exceeds ${options.maxPathLength} characters at the destination` });
        continue;
      }

      if (st.isDirectory()) {
        dirsSeen++;
        inventory.entries.set(rel, { relPath: rel, ...src, name: destName, kind: 'dir', size: 0, mtimeMs: st.mtimeMs, ino: st.ino });
        await walk(path.join(dirAbs, name), rel, srcRel, git && { ...git, ignored: isIgnoredFolder(git, srcRel) });
      } else {
        filesSeen++;
        const entry: LocalEntry = { relPath: rel, ...src, name: destName, kind: 'file', size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
        if (st.size > 0 && st.blocks === 0) entry.possiblyDataless = true;
        inventory.entries.set(rel, entry);
      }
      if ((filesSeen + dirsSeen) % 200 === 0) options.onProgress?.(filesSeen, dirsSeen);
    }

    for (const name of collided) {
      const rel = joinRel(dirRel, toDestinationName(name));
      const srcRel = joinRel(dirSrcRel, name);
      const problem: LocalProblem = {
        kind: 'caseCollision',
        relPath: rel,
        ...(srcRel === rel ? {} : { sourceRelPath: srcRel }),
        detail: 'another item in the same folder gets the same name at the destination (names that differ only by case, Unicode normalization or substituted characters); the destination cannot store both',
      };
      inventory.problems.push(problem);
      // Remove the colliding entries (and their descendants) from the mirrorable set.
      for (const k of [...inventory.entries.keys()]) {
        if (k === rel || k.startsWith(rel + '/')) inventory.entries.delete(k);
      }
    }
  };

  await walk(rootPath, '', '');
  options.onProgress?.(filesSeen, dirsSeen);
  return inventory;
}

/** Absolute path on disk of a scanned item (its destination path may differ: see LocalEntry.sourceRelPath). */
export function sourcePathOf(rootPath: string, item: { relPath: string; sourceRelPath?: string }): string {
  return path.join(rootPath, ...(item.sourceRelPath ?? item.relPath).split('/'));
}
