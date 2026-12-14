# What "mirror" means — and what is not mirrored

Mirror guarantees, after a run that ends as **Completed**, that for every enabled pair the set of
**relative paths** and the **byte content of regular files** on OneDrive equal those of the Mac
folder, including empty sub-folders. Everything else is best-effort or out of scope, as listed below.

## Content comparison

| Situation | Behaviour |
|---|---|
| Same path, different size | Re-uploaded. |
| Same path, same size | OneDrive: local `quickXorHash` compared with `file.hashes.quickXorHash` (the only hash available on OneDrive for Business; also present on personal accounts). Remote disk: SHA-1 computed on the remote machine (cached in `.mirror-manifest.json` by size + mtime). Equal → skipped. |
| The destination reports no hash for a file | Re-uploaded, with a warning (`remote.noHash`). Zero-byte files are considered identical by size. On the remote disk this happens when the hash command is unavailable or set to *None* (`remote.hashingUnavailable`). |
| After each upload | OneDrive: the driveItem returned by Graph is verified (size and `quickXorHash`). Remote disk: the uploaded files are hashed remotely and compared, in batches of 2,000 files (or 2 GB) while the run goes on. A mismatch is an error and prevents deletions. |
| Local hash cache | Hashes are cached per absolute path with size + mtime + inode (`hash-cache.json` in the app's data folder). A changed size/mtime invalidates the entry. The cache never replaces the remote comparison. |

## Items that are **not** representable on OneDrive (reported, never silently skipped)

Each of these produces an **error** in the run details and makes the run *Incomplete*. The
corresponding path on OneDrive (if any) is **protected**: Mirror neither uploads nor deletes it.

| Local item | Handling |
|---|---|
| Symbolic links (files or folders) | Not followed, not uploaded. Reported as a warning (`local.symlink`): the run still ends "Completed with warnings". Links pointing outside the source are therefore never traversed. Aliases (Finder) are regular files and are uploaded as the small alias file they are. |
| Sockets, FIFOs, devices | Not mirrored. Reported as a warning (`local.special`). |
| Names containing `" * : < > ? \ |` | Mirrored. At the destination each of these characters is stored as its full-width look-alike (`＂ ＊ ： ＜ ＞ ？ ＼ ｜`); the local file is never renamed. The substitution is one-way: items are matched by their destination name, nothing is converted back. |
| Office lock files: files whose name starts with `~$` | Always skipped, like the excluded names (not reported). A *folder* starting with `~$` is `local.invalidName`. |
| Names with control characters, names ending with `.`, with leading/trailing spaces, longer than 255 chars, reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM0–9`, `LPT0–9`); on OneDrive only, also `.lock`, `desktop.ini` and names containing `_vti_` | `local.invalidName`. Folders with invalid names are not descended into. |
| Two siblings whose names differ only by case or Unicode normalization (`Report.pdf` / `report.pdf`, `Café` NFC / NFD), or that become equal after the substitution above (`a?.txt` / `a？.txt`) | The destination cannot hold both: `local.caseCollision`; **both** items (and their subtrees) are left out and their remote paths protected. |
| Full path at the destination longer than the limit: 400 characters on OneDrive; on a Windows remote disk 240, or 4000 when the machine accepts long paths | `local.pathTooLong`. |
| iCloud "evicted" placeholders (`.name.icloud`) | `local.cloudPlaceholder` — download the file locally first. Files that are *dataless* in other ways (zero allocated blocks) are read normally; reading triggers the system's on-demand download, and a read failure is reported. |
| Files unreadable at hash time | `local.unreadable`; the remote copy is protected. |

Items that could not be enumerated at all (a sub-folder that cannot be listed, a disconnected disk,
permission denied, I/O error) **abort the whole pair before any cloud change**. A partial local
listing is never treated as "the files were deleted".

## Excluded by default (configurable in Settings)

`.DS_Store`, `.localized`, `Icon\r`, `.Trashes`, `.Spotlight-V100`, `.fseventsd`, `.TemporaryItems`,
`.DocumentRevisions-V100`, `.VolumeIcon.icns`, `.com.apple.timemachine.donotpresent`, `desktop.ini`,
`Thumbs.db`, `node_modules`, and names starting with `._` (AppleDouble resource forks). Excluded items
are not part of the source, so a copy of them at the destination is removed. Other hidden files
(dotfiles) **are** mirrored.

`node_modules` folders (dependencies that `npm install` downloads again, typically tens of thousands
of small files) joined the list later: it is added once to a configuration saved before that. Remove
the name in Settings to mirror them.

## Build output and downloaded libraries (Settings, on by default)

What a tool makes or downloads again is not worth a place in a backup, and it is most of the files of
a folder of projects. With **Leave out build output and downloaded libraries** on, these folders are
treated like the excluded names: not mirrored, and removed from the destination if they are there.
Nothing is ever changed on the Mac.

| Left out | How it is recognised |
|---|---|
| Dependencies of Node.js | The name `node_modules` (in the excluded names). |
| Compiled Python and tool caches | The names `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.tox`, `.dart_tool`, `.gradle`, `.nyc_output`, `.parcel-cache`, `.turbo`, `.next`, `.nuxt`, `.svelte-kit`, `.angular`, `DerivedData` (in the excluded names, editable). |
| Python virtual environments | Any folder that contains `pyvenv.cfg`, whatever its name. |
| Cache folders | Any folder that contains a valid `CACHEDIR.TAG`; a folder named `cache` or `.cache` that Git ignores. |
| Build output | A folder named `dist`, `build`, `out`, `release`, `target`, `bin`, `obj`, `coverage`, `vendor`, `Pods`, `Debug`, `Release`, `.build` or `_build`, when **both** hold: the `.gitignore` of its repository ignores it, and it sits next to a project file (`package.json`, `pyproject.toml`, `requirements.txt`, `Cargo.toml`, `pom.xml`, `build.gradle`, `pubspec.yaml`, `CMakeLists.txt`, `Makefile`, `go.mod`, `*.spec`, `*.xcodeproj`, …). |

A name alone is never enough for the last group: a `build` folder that holds the icons of an app and
is not ignored by Git is mirrored, and so is a `dist` folder outside a Git repository. What Git
ignores is not left out either unless it has one of these names: data, models, `.env` files and other
things that are only on the Mac stay in the mirror.

Rules read: the `.gitignore` files of the repository (nested ones included) and `.git/info/exclude`.
The user's global ignore file is not read. The log of each run lists the folders left out and why.
Whole tools that were downloaded, such as an SDK cloned from GitHub, are not recognised: to leave one
out, add its folder name to the excluded names.

## macOS metadata that is lost

OneDrive stores a byte stream per file; Mirror does not try to encode anything else.

- **Extended attributes** (`com.apple.*`, Finder tags/colours, quarantine flag, custom icons, Spotlight comments) — not mirrored.
- **Resource forks** — not mirrored (`._*` files excluded).
- **POSIX permissions, owner/group, flags** (locked, hidden), **ACLs** — not mirrored.
- **Timestamps** — OneDrive sets its own `lastModifiedDateTime` on upload; creation/modification dates of the Mac files are not preserved.
- **Packages / bundles** (`.app`, `.rtfd`, `.pages`, `.photoslibrary`, …) are directories and are mirrored as ordinary folders with their inner files. They open as folders on the OneDrive website; the Mac bundle semantics (and code signatures that depend on xattrs) are not preserved.
- **Hard links** are uploaded as independent copies. **Sparse files** are uploaded at full logical size.
- **Case-only renames** (`readme.md` → `README.md`) are treated as the same item; a warning is shown and the OneDrive name keeps its previous case.
- **Name normalization**: OneDrive may normalize Unicode names; Mirror matches names case- and normalization-insensitively, so such differences do not cause re-uploads.

## Concurrency and consistency

- Mirror is **not atomic**: a run is a sequence of independent Graph calls. If it is interrupted, the
  destination can hold a mixture of old and new state; the next Clone converges again.
- Order within a pair: type fixes → folders → moves → uploads (+verification) → **deletions last**.
  Deletions run **only if every copy succeeded and the run was not cancelled**; otherwise they are
  skipped and listed (`deletions.skipped`).
- Every deletion is guarded by a precondition: `If-Match` with the eTag seen during inventory on
  OneDrive; size + modification time on the remote disk. An item changed at the destination in the
  meantime is **not** deleted (`remote.changed`) and the run is *Incomplete*; folders are re-checked to
  be empty right before deletion (`remote.folderNotEmpty`).
- Remote disk uploads are written to `<name>.mirror-part` and renamed over the target; an interrupted
  transfer is resumed from the partial file on the next run and verified by hash.
- A long run saves its bookkeeping (the destination's hash manifest, the local hash cache) every five
  minutes. After an interruption — also quitting the app — the next Clone hashes again, on both
  sides, only the files handled after the last save; nothing is uploaded twice.
- Local files changed during the run are detected by a final re-scan (`local.changedDuringRun`) and
  the run is reported as *Incomplete* ("not guaranteed consistent").
- A type mismatch (file ↔ folder at the same path) requires removing the remote item before uploading;
  this is the one deletion that happens before uploads, still guarded by `If-Match`.
- Deleted OneDrive items go to the OneDrive **recycle bin** (Graph `DELETE` semantics), from which you
  can restore them for a limited time. Deletions on the remote disk are immediate.

## Scope of deletions

Mirror deletes only inside the destination folder of each configured pair. On OneDrive the folder is
identified by its persistent item ID and verified before every run to still be a child of the
configured root folder with the configured name. On the remote disk the root folder must carry the
`.mirror-destination.json` marker with the id recorded at set-up time, and the server must present the
recorded host key. If a destination was moved, renamed or deleted, the disk is not mounted, or the
marker is missing/different, the pair is skipped with an explanation and nothing is changed. The
OneDrive root and a drive root are never valid destinations. Removing a pair, changing its destination
name, or changing a root never deletes the old destination folder.

## Remote disk specifics

- Names follow the Windows/NTFS rules (same substituted characters and device names as OneDrive; the
  names that only OneDrive refuses, `.lock`, `desktop.ini` and names with `_vti_`, are copied);
  NTFS is case-insensitive (case collisions are reported like on OneDrive).
- Full paths on Windows are limited to 240 characters by default. When a source contains longer
  paths, Mirror checks whether the remote machine accepts them (it creates and removes a test folder
  `.mirror-probe-…` in the root, storing and hashing a file at a path of more than 300 characters) and
  raises the limit to 4000 when it does. Otherwise the over-long items are reported with the reason.
- Modification times are preserved with one-second precision; nothing else (permissions, xattrs) is.
- Mirror's bookkeeping files `.mirror-destination.json` (root) and `.mirror-manifest.json`
  (each destination) live next to your data; local items with these names, or ending in
  `.mirror-part`, are reserved and reported.
- Linux/NAS hosts work with the `sha1sum` hash command; without any hash tool Mirror compares by size
  only and says so in every run.
