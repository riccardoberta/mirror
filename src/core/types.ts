/**
 * Core domain types for the Mirror engine.
 *
 * The engine is platform-agnostic Node code (no Electron imports) so that it can be
 * unit-tested with a fake Graph server and reused by the real-OneDrive test script.
 */

/** Relative POSIX-style path inside a pair ("" is the pair root). Always '/'-separated. */
export type RelPath = string;

export type LocalKind = 'file' | 'dir';

export interface LocalEntry {
  /**
   * Path of the item at the destination, relative to the pair. It equals the path on disk except
   * for the characters the destination cannot store, which are substituted (see toDestinationName).
   */
  relPath: RelPath;
  /** Path on disk relative to the source folder; set only when it differs from `relPath`. */
  sourceRelPath?: RelPath;
  /** Name of the last path component, as stored at the destination. */
  name: string;
  kind: LocalKind;
  size: number;
  /** Modification time in milliseconds (float, as reported by fs.Stats.mtimeMs). */
  mtimeMs: number;
  /** Inode number when available; used as part of the hash-cache key. */
  ino: number;
  /** Heuristic: size > 0 but zero allocated blocks. May be a dataless/cloud-only file (or a compressed one). */
  possiblyDataless?: boolean;
}

export type LocalProblemKind =
  | 'symlink' // symbolic link (not followed, never uploaded)
  | 'special' // socket, FIFO, device, etc.
  | 'invalidName' // name not representable at the destination, even after substituting forbidden characters
  | 'caseCollision' // two siblings get the same destination name (case, Unicode normalization, substituted characters)
  | 'cloudPlaceholder' // ".icloud" placeholder, content not on disk
  | 'pathTooLong'
  | 'unreadable'; // stat/read failed for this item (scan is still complete)

export interface LocalProblem {
  kind: LocalProblemKind;
  /** Destination-relative path (what must be protected at the destination). */
  relPath: RelPath;
  /** Path on disk relative to the source folder; set only when it differs from `relPath`. */
  sourceRelPath?: RelPath;
  detail: string;
}

export interface LocalInventory {
  rootPath: string;
  /** Keyed by relPath. Does not include the pair root itself. */
  entries: Map<RelPath, LocalEntry>;
  /** Items that cannot be mirrored. They are reported, never silently skipped. */
  problems: LocalProblem[];
  /** Source paths excluded by the name filters (e.g. .DS_Store) or as Office lock files ("~$…"). Informational only. */
  excluded: RelPath[];
  /** Folders left out because a tool makes them again (also listed in `excluded`), with the reason. */
  derived: { relPath: RelPath; reason: string }[];
  scannedAt: number;
}

export type RemoteKind = 'file' | 'folder';

export interface RemoteEntry {
  /** Backend reference: driveItem id on OneDrive, absolute remote path on SFTP. */
  id: string;
  relPath: RelPath;
  name: string;
  kind: RemoteKind;
  size: number;
  eTag?: string;
  cTag?: string;
  /** Modification time (ms) when the backend exposes it (SFTP); used with size as deletion precondition. */
  mtimeMs?: number;
  parentId: string;
  quickXorHash?: string;
  sha1Hash?: string;
  /** For folders: number of children as reported by Graph at inventory time. */
  childCount?: number;
  /** Graph "package" facet (e.g. OneNote notebooks). Treated like a folder item we must not descend into. */
  isPackage?: boolean;
}

export interface RemoteInventory {
  driveId: string;
  destinationId: string;
  /** Keyed by relPath (case preserved as on OneDrive). */
  entries: Map<RelPath, RemoteEntry>;
  listedAt: number;
}

/* ----------------------------- Plan ----------------------------- */

export type PlanOp =
  | { type: 'mkdir'; relPath: RelPath; reason: 'missing' }
  | {
      /** Remote has a file where local has a folder (or vice versa): delete remote item first. */
      type: 'replaceType';
      relPath: RelPath;
      remote: RemoteEntry;
      localKind: LocalKind;
    }
  | { type: 'upload'; relPath: RelPath; local: LocalEntry; reason: 'new' | 'changed' | 'unverifiable' ; remote?: RemoteEntry }
  | {
      /** Rename/move detected by identical size+hash: PATCH instead of upload+delete. Falls back to upload+delete on failure. */
      type: 'move';
      fromRelPath: RelPath;
      toRelPath: RelPath;
      remote: RemoteEntry;
      local: LocalEntry;
    }
  | { type: 'deleteFile'; relPath: RelPath; remote: RemoteEntry }
  | { type: 'deleteFolder'; relPath: RelPath; remote: RemoteEntry };

export interface PlanStats {
  mkdirs: number;
  uploadsNew: number;
  uploadsChanged: number;
  moves: number;
  deletesFiles: number;
  deletesFolders: number;
  typeReplacements: number;
  unchanged: number;
  bytesToUpload: number;
}

export interface Plan {
  ops: PlanOp[];
  stats: PlanStats;
  /** Local relPaths we need a hash for before uploading (always true now, kept for clarity). */
  skippedIdentical: RelPath[];
}

/* ---------------------------- Results --------------------------- */

export type IssueSeverity = 'error' | 'warning';

export interface Issue {
  severity: IssueSeverity;
  code: string;
  relPath?: RelPath;
  message: string;
}

export type PairOutcome =
  | 'completed' // plan fully executed and verified, no issues
  | 'completedWithWarnings' // executed; warnings but no errors (e.g. excluded names)
  | 'incomplete' // some operations failed or divergences remain
  | 'aborted' // pair aborted before any cloud change (inventory/safety failure)
  | 'cancelled'
  | 'skipped'; // disabled pair

export interface PairRunResult {
  pairId: string;
  outcome: PairOutcome;
  startedAt: number;
  finishedAt: number;
  issues: Issue[];
  counters: {
    foldersCreated: number;
    filesUploaded: number;
    bytesUploaded: number;
    moves: number;
    filesDeleted: number;
    foldersDeleted: number;
    unchanged: number;
    failed: number;
  };
  /** Whether cloud deletions were executed (false when uploads failed or run was cancelled). */
  deletionsExecuted: boolean;
}

export type RunOutcome = 'completed' | 'completedWithWarnings' | 'incomplete' | 'cancelled' | 'failed';

export interface RunResult {
  startedAt: number;
  finishedAt: number;
  outcome: RunOutcome;
  pairs: PairRunResult[];
  issues: Issue[];
}

/* ---------------------------- Progress -------------------------- */

export type Phase =
  | 'idle'
  | 'preparing'
  | 'scanningLocal'
  | 'listingRemote'
  | 'hashing'
  | 'planning'
  | 'creatingFolders'
  | 'uploading'
  | 'verifying'
  | 'deleting'
  | 'finalizing'
  | 'done';

export interface Progress {
  phase: Phase;
  pairId?: string;
  pairLabel?: string;
  message?: string;
  currentPath?: string;
  /** Pair-level counters. */
  itemsDone: number;
  itemsTotal: number;
  bytesDone: number;
  bytesTotal: number;
  /** Counters of the current phase when it works through a known number of items (folders to create, files to hash, upload, verify or remove). */
  stepDone?: number;
  stepTotal?: number;
  pairIndex: number;
  pairCount: number;
}

export type ProgressListener = (p: Progress) => void;

/* ------------------------- Configuration ------------------------ */

export interface EngineOptions {
  /** Exact file/folder names to exclude anywhere (case-sensitive, e.g. ".DS_Store"). */
  excludeNames: string[];
  /** Glob-less prefix exclusions (e.g. "._" for AppleDouble files). */
  excludePrefixes: string[];
  /**
   * When false (default) a readable but empty source whose destination still has content
   * aborts the pair instead of wiping the destination. Protects against unmounted volumes
   * that appear as empty directories.
   */
  allowEmptySourceToWipeDestination: boolean;
  /**
   * Leave out the folders that tools make again: Python virtual environments, cache folders marked
   * with CACHEDIR.TAG, and folders with a typical output name (`dist`, `build`, …) that the
   * `.gitignore` of their repository ignores. Like the excluded names, they are not mirrored and
   * their copies at the destination are removed.
   */
  skipDerivedFolders: boolean;
  /** Parallel uploads (1..8). */
  uploadConcurrency: number;
  /** Files at or above this size use resumable upload sessions. */
  largeFileThreshold: number;
  /** Upload session fragment size; must be a multiple of 320 KiB. */
  uploadChunkSize: number;
  /** Max path length accepted by OneDrive (characters, decoded, including destination path). */
  maxPathLength: number;
  /**
   * Uploaded files are verified in batches while the run goes on, not all together at the end:
   * a batch closes at this many files or `verifyBatchBytes`, whichever comes first.
   */
  verifyBatchFiles: number;
  verifyBatchBytes: number;
  /**
   * Minimum time between two saves of the run's bookkeeping (destination hash manifest, local hash
   * cache) while the run goes on. An interrupted run has to check again only what came after the
   * last save.
   */
  checkpointIntervalMs: number;
}

/**
 * Folders that only a tool writes, under a name nobody else uses: compiled Python, the caches of
 * test runners, linters and bundlers, the packages and output of Dart, Gradle and Xcode.
 */
export const DERIVED_EXCLUDE_NAMES = [
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.dart_tool',
  '.gradle',
  '.nyc_output',
  '.parcel-cache',
  '.turbo',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.angular',
  'DerivedData',
];

export const DEFAULT_EXCLUDE_NAMES = [
  '.DS_Store',
  '.localized',
  'Icon\r',
  '.Trashes',
  '.Spotlight-V100',
  '.fseventsd',
  '.TemporaryItems',
  '.DocumentRevisions-V100',
  '.VolumeIcon.icns',
  '.com.apple.timemachine.donotpresent',
  'desktop.ini',
  'Thumbs.db',
  // Dependencies that the package manager downloads again: tens of thousands of small files.
  'node_modules',
  ...DERIVED_EXCLUDE_NAMES,
];

export const DEFAULT_EXCLUDE_PREFIXES = ['._'];

export const DEFAULT_ENGINE_OPTIONS: EngineOptions = {
  excludeNames: DEFAULT_EXCLUDE_NAMES,
  excludePrefixes: DEFAULT_EXCLUDE_PREFIXES,
  allowEmptySourceToWipeDestination: false,
  skipDerivedFolders: true,
  uploadConcurrency: 3,
  largeFileThreshold: 4 * 1024 * 1024,
  uploadChunkSize: 32 * 320 * 1024, // 10 MiB
  maxPathLength: 400,
  verifyBatchFiles: 2000,
  verifyBatchBytes: 2 * 1024 * 1024 * 1024,
  checkpointIntervalMs: 5 * 60 * 1000,
};

export type PairTarget =
  | {
      kind: 'onedrive';
      /** Persistent identity of the destination folder (child of the managed root). */
      driveId: string;
      destinationId: string;
      /** Persistent identity of the managed root folder. The destination must still be its child. */
      rootId: string;
    }
  | {
      kind: 'sftp';
      /** Folder name under the remote root (also the destination's identity, together with the root marker). */
      destinationName: string;
    };

export interface PairSpec {
  id: string;
  label: string;
  sourcePath: string;
  destinationName: string;
  target: PairTarget;
}
