import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type { EngineOptions, LocalEntry, LocalInventory, LocalProblem } from './types.js';
import { RESERVED_NAMES } from './backend.js';
import { collisionKey, isOfficeLockFile, joinRel, toDestinationName, validateOneDriveName } from './names.js';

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
  signal?: AbortSignal;
  onProgress?: (filesSeen: number, dirsSeen: number) => void;
}

export function scanOptionsFrom(opts: EngineOptions, destinationPrefixLength: number, signal?: AbortSignal): ScanOptions {
  return {
    excludeNames: new Set(opts.excludeNames),
    excludePrefixes: opts.excludePrefixes,
    destinationPrefixLength,
    maxPathLength: opts.maxPathLength,
    signal,
  };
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
    scannedAt: Date.now(),
  };
  let filesSeen = 0;
  let dirsSeen = 0;

  // dirRel: path at the destination (substituted names); dirSrcRel: path on disk.
  const walk = async (dirAbs: string, dirRel: string, dirSrcRel: string): Promise<void> => {
    if (signal?.aborted) throw new ScanError('Scan cancelled', 'cancelled');
    let dirents: Dirent[];
    try {
      dirents = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const kind = code === 'EACCES' || code === 'EPERM' ? 'permissionDenied' : 'ioError';
      throw new ScanError(`Cannot list folder "${dirRel || '.'}": ${code ?? String(err)}`, kind, dirRel);
    }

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
        inventory.problems.push({ kind: 'symlink', relPath: rel, ...src, detail: 'symbolic links are not followed and not mirrored' });
        continue;
      }
      if (!st.isFile() && !st.isDirectory()) {
        inventory.problems.push({ kind: 'special', relPath: rel, ...src, detail: 'not a regular file or folder' });
        continue;
      }

      if (st.isFile() && /^\..+\.icloud$/.test(name)) {
        inventory.problems.push({ kind: 'cloudPlaceholder', relPath: rel, ...src, detail: 'cloud-only placeholder; download the file locally first' });
        continue;
      }

      const v = name.endsWith('.mirror-part') ? { ok: false, reason: 'suffix ".mirror-part" is reserved by Mirror' } : validateOneDriveName(destName);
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
        await walk(path.join(dirAbs, name), rel, srcRel);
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
