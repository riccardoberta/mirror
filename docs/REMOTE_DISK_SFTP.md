# Remote disk: an external drive on a Windows 11 PC, reached through Tailscale

Mirror can mirror folders to a disk attached to another computer that is always on, without any
Mirror software on that computer: it uses the **OpenSSH Server built into Windows** (SFTP for files,
one PowerShell command for content hashes) over your **Tailscale** network. Everything on the disk is
plain files and folders.

This guide is for **Windows 11 with an administrator account** (the account you sign in with). It
takes about ten minutes. Steps marked *(PowerShell as Administrator)* are run in a terminal opened
with right-click → *Run as administrator*.

## 1. Install Tailscale on both machines

1. Install Tailscale on the Windows PC and on the Mac and sign both into the same tailnet.
2. Note the Windows machine's name in the Tailscale admin console or app, e.g. `desktop-pc`.
   With MagicDNS on, the Mac can reach it as `desktop-pc` or `desktop-pc.<tailnet>.ts.net`; the
   `100.x.y.z` address works too. Mirror's *Host* field takes any of these.
3. Make sure the Windows PC does not sleep (Settings → System → Power: *Screen and sleep → Never*
   when plugged in) and that the external disk stays mounted with a fixed drive letter
   (Disk Management → right-click the volume → *Change Drive Letter and Paths*; choose e.g. `D:`).

## 2. Enable the OpenSSH Server on Windows

*(PowerShell as Administrator)*

```powershell
# Install the server feature (the client is usually present already)
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0

# Start it now and at every boot
Start-Service sshd
Set-Service -Name sshd -StartupType Automatic

# Check
Get-Service sshd
```

Windows adds a firewall rule *OpenSSH SSH Server (sshd)* for port 22 on all interfaces. Restrict it
to the Tailscale network only, so nothing else can reach the server:

```powershell
Set-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -RemoteAddress 100.64.0.0/10
```

(`100.64.0.0/10` is the Tailscale address range. If the rule name differs, list it with
`Get-NetFirewallRule -DisplayName "OpenSSH*"`.)

## 3. Create an SSH key on the Mac

In Terminal on the Mac (press Enter for the default path; a passphrase is optional — if you set one,
enter it in Mirror and it is stored encrypted in the Keychain):

```bash
ssh-keygen -t ed25519 -C "mirror@mac"
cat ~/.ssh/id_ed25519.pub
```

Copy the single line printed by `cat` (it starts with `ssh-ed25519`).

## 4. Authorise the key on Windows (administrator account)

For members of the *Administrators* group, Windows OpenSSH reads the keys from
`C:\ProgramData\ssh\administrators_authorized_keys`, **not** from the user's `.ssh` folder, and the
file must have restrictive permissions or it is ignored.

*(PowerShell as Administrator)* — paste your public key in place of `ssh-ed25519 AAAA… mirror@mac`:

```powershell
$key = 'ssh-ed25519 AAAA... mirror@mac'
$file = 'C:\ProgramData\ssh\administrators_authorized_keys'
Add-Content -Path $file -Value $key -Encoding ascii

# Required ACL: only SYSTEM and Administrators
icacls $file /inheritance:r /grant "SYSTEM:(F)" /grant "BUILTIN\Administrators:(F)"
```

If your Windows user is **not** an administrator, use `C:\Users\<user>\.ssh\authorized_keys`
instead (create the `.ssh` folder; no special ACL needed).

Optional hardening — disable password logins so only keys work. Edit
`C:\ProgramData\ssh\sshd_config` (Notepad as Administrator), set

```
PasswordAuthentication no
PubkeyAuthentication yes
```

and restart the service: `Restart-Service sshd`.

## 5. Test from the Mac

```bash
ssh <windows-user>@desktop-pc 'powershell -NoProfile -Command "Get-FileHash -Algorithm SHA1 C:\Windows\notepad.exe | Select -Expand Hash"'
```

- The first time, ssh shows the server's key fingerprint and asks to continue — type `yes`.
- You should see a 40-character hash and no password prompt. If you are asked for a password, the key
  was not accepted: check the file path and the `icacls` step above.
- `powershell` must be found: this is the command Mirror uses to hash files on the PC.

Find the Windows user name with `whoami` in a Windows terminal (use the part after the backslash, or
the full `user@domain` / Microsoft-account e-mail if `whoami` shows one).

## 6. Configure Mirror

Mirror → Settings → **Remote disk**:

| Field | Value |
|---|---|
| Host | `desktop-pc` (or `desktop-pc.<tailnet>.ts.net`, or `100.x.y.z`) |
| User name | the Windows user from `whoami` |
| Port | `22` |
| Private key file | `~/.ssh/id_ed25519` |
| Key passphrase | only if you set one |
| Root folder | e.g. `D:\Mirror` — a folder on the external disk, never the drive root itself |
| Remote hash command | *PowerShell Get-FileHash (Windows)* |

1. **Test connection** — connects, shows the host key fingerprint and records it (trust on first use:
   from now on Mirror refuses to talk to a server presenting a different key — if you reinstall
   Windows, press *forget* next to the fingerprint), checks the root and that remote hashing works.
2. **Set up root folder** — creates `D:\Mirror` if needed and writes `.mirror-destination.json`
   inside it. This marker carries a unique id: before every Clone, Mirror checks that the root exists
   and carries exactly that id. An unplugged disk, an empty mount point or a different machine never
   look like "the files were deleted" — the pair is simply skipped.
3. Add folders and pick **Remote disk** as the destination. Each gets `D:\Mirror\<name>`.
4. Confirm the mirror warning, press **Clone**.

## How files are compared and verified on the remote disk

- Content hashes (SHA-1) are computed **on the Windows PC** with `Get-FileHash`, in batches, so only
  hashes travel over the network. They are cached in `.mirror-manifest.json` inside each destination
  folder (keyed by size and modification time); untouched files are never re-hashed.
- Every upload goes to `<name>.mirror-part`, gets the local modification time, and is renamed over the
  final name atomically; it is then hashed remotely and compared with the local file.
- An interrupted transfer is resumed from the partial file on the next Clone and verified.
- Files are verified in batches while the run goes on, and the manifest is saved every five minutes:
  an interrupted run checks again only what it handled after the last save.

## Speed

Most of the time of a Clone with many small files is spent by the remote machine, not by the network:
every file costs it a handful of requests (create, write, close, set the time, rename), and an SSH
server answers the requests of one connection one at a time.

- *Parallel uploads* in Settings (1–8, default 3) is the number of SSH connections used for uploads:
  each upload runs on its own. Raise it when the folders hold many small files; lower it if the PC
  becomes unresponsive. If the PC does not accept that many connections, Mirror carries on with the
  ones it got and reports it (`remote.fewerConnections`).
- Folders that only hold generated files are best left out: `node_modules` is excluded by default, and
  other names can be added under *Excluded names* in Settings.
- A small file that is new at the destination costs about five requests.
- Deletions compare size and modification time with the inventory taken at the start of the run and
  skip items that changed in the meantime; folders are removed only when empty.
- If `Get-FileHash` is not available (e.g. a NAS), set *Remote hash command* to `sha1sum` (Linux) or
  `None`; with `None` Mirror compares by size only and says so in every run.

## Limits specific to the remote disk

- Windows file names: the rules of OneDrive, minus the few that only OneDrive has (`.lock`,
  `desktop.ini` and names with `_vti_` are copied). The characters `" * : < > ? \ |` are stored as
  their full-width look-alikes (`＂ ＊ ： ＜ ＞ ？ ＼ ｜`), so the names on the disk differ slightly from
  the ones on the Mac; reserved names and names with trailing dots or spaces are reported.
- Paths over 260 characters: Windows refuses them unless the machine supports long paths. Mirror
  keeps a limit of 240 characters by default and, when a source contains longer paths, tests the
  machine by itself: it creates a temporary folder `.mirror-probe-…` in the root, stores and hashes a
  file at a path of more than 300 characters, and removes the folder. If the test succeeds the limit
  is lifted; if not, the over-long items are reported with the reason (see *Enabling long paths*
  below). *Test connection* runs the same test on a root that is already set up and shows the result.
- NTFS is case-insensitive: two Mac files differing only by case cannot both be mirrored (reported).
- Modification times are kept with one-second precision; permissions, extended attributes and resource
  forks are not transferred (same as OneDrive, see `LIMITS.md`).
- Deleted remote files are **not** moved to a recycle bin (unlike OneDrive): deletion is immediate.
- Throughput depends on the Tailscale path (direct peer-to-peer is fast; relayed DERP connections are
  slower). Mirror keeps one SSH connection per pair and pipelines requests.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Timed out connecting` | Tailscale not connected on one side, PC asleep, or firewall rule not matching. Try `tailscale ping desktop-pc` from the Mac. |
| `Authentication failed` | Key not in `administrators_authorized_keys`, wrong ACL (`icacls` step), wrong user name, or wrong key file. Test with `ssh -v user@host`. |
| `host key … does not match` | The PC was reinstalled or replaced. Verify, then press *forget* next to the fingerprint and test again. |
| `remote hashing failed` | `powershell` not on PATH for the SSH session or execution blocked. Run the test command from step 5. |
| Pair skipped with `destination.markerMissing` | Disk not mounted, letter changed, or the marker was deleted. Fix the mount; if the marker is gone for good, *Set up root again* (adopts an existing marker or writes a new one — a new id requires confirming the warning again). |
| Path too long errors | The message says why the remote machine did not accept a longer path. Enable long paths on Windows (below), then press *Test connection*: it must report that long paths are supported. Shortening the root folder path also helps. |

## Enabling long paths on the Windows machine

Needed only when Mirror reports `path exceeds 240 characters at the destination` together with
`the remote Windows machine did not accept a longer test path`. In an **administrator** PowerShell on
the Windows PC:

```powershell
New-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem" -Name "LongPathsEnabled" -Value 1 -PropertyType DWORD -Force
Restart-Service sshd
```

Then press *Test connection* in Mirror: the result must include "Long paths (over 260 characters) are
supported". Nothing has to be changed on the Mac. If the reason given is that the SSH server stores
long paths but the hash command cannot read them, update Windows PowerShell/.NET Framework (4.6.2 or
later is required), or set *Remote hash command* to `None` to compare by size only.
