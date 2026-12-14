import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_EXCLUDE_NAMES, DEFAULT_EXCLUDE_PREFIXES, DERIVED_EXCLUDE_NAMES } from '../core/types.js';
import type { Acknowledgement, AccountInfo, AppSettings, PairConfig, RootFolderInfo, RunSummary, SftpSettings } from '../shared/ipc.js';

export interface PersistedSftp extends SftpSettings {
  /** Passphrase encrypted with safeStorage (base64). */
  passphraseEncrypted?: string;
}

export interface PersistedConfig {
  version: number;
  settings: AppSettings;
  account?: AccountInfo;
  root?: RootFolderInfo;
  sftp?: PersistedSftp;
  pairs: PairConfig[];
  acknowledgement?: Acknowledgement;
  lastRun?: RunSummary;
  lastSuccessfulRun?: { at: number; summary: string };
}

export const DEFAULT_SETTINGS: AppSettings = {
  clientId: '',
  tenant: 'organizations',
  excludeNames: DEFAULT_EXCLUDE_NAMES,
  excludePrefixes: DEFAULT_EXCLUDE_PREFIXES,
  allowEmptySourceToWipeDestination: false,
  skipDerivedFolders: true,
  uploadConcurrency: 3,
};

export const DEFAULT_SFTP: SftpSettings = {
  host: '',
  port: 22,
  username: '',
  privateKeyPath: '~/.ssh/id_ed25519',
  hasPassphrase: false,
  rootPath: 'D:\\Mirror',
  hashCommand: 'powershell',
};

/**
 * Version of the persisted configuration.
 * 2: `node_modules` joined the default excluded names; it is added once to a configuration saved
 *    before that (the list stays editable in Settings, and a later removal is respected).
 * 3: saving the Settings used to turn the excluded name "Icon\r" (the Finder's custom folder icon,
 *    whose name ends with a carriage return) into "Icon"; it is put back.
 * 4: the folders that only tools write (`__pycache__`, `.dart_tool`, …) joined the default excluded
 *    names; like `node_modules`, they are added once to a configuration saved before that.
 */
export const CONFIG_VERSION = 4;

/** JSON configuration persisted in the app's user-data folder. Written atomically. */
export class ConfigStore {
  private data: PersistedConfig = { version: CONFIG_VERSION, settings: { ...DEFAULT_SETTINGS }, pairs: [] };

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedConfig>;
      const settings = { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) };
      const savedBy = parsed.version ?? 1;
      if (savedBy < 2 && !settings.excludeNames.includes('node_modules')) settings.excludeNames = [...settings.excludeNames, 'node_modules'];
      if (savedBy < 4) settings.excludeNames = [...settings.excludeNames, ...DERIVED_EXCLUDE_NAMES.filter((n) => !settings.excludeNames.includes(n))];
      if (savedBy < 3 && !settings.excludeNames.includes('Icon\r')) settings.excludeNames = settings.excludeNames.map((n) => (n === 'Icon' ? 'Icon\r' : n));
      this.data = {
        version: CONFIG_VERSION,
        settings,
        account: parsed.account,
        root: parsed.root,
        sftp: parsed.sftp ? { ...DEFAULT_SFTP, ...parsed.sftp } : undefined,
        pairs: Array.isArray(parsed.pairs) ? parsed.pairs.map((p) => ({ ...p, target: p.target ?? 'onedrive' })) : [],
        acknowledgement: parsed.acknowledgement,
        lastRun: parsed.lastRun,
        lastSuccessfulRun: parsed.lastSuccessfulRun,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  get(): PersistedConfig {
    return this.data;
  }

  async update(mutate: (c: PersistedConfig) => void): Promise<PersistedConfig> {
    mutate(this.data);
    await this.save();
    return this.data;
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    await fs.rename(tmp, this.file);
  }
}

export function oneDriveReady(c: PersistedConfig): boolean {
  return Boolean(c.account && c.root);
}

export function sftpReady(c: PersistedConfig): boolean {
  const s = c.sftp;
  return Boolean(s && s.host && s.username && s.privateKeyPath && s.rootPath && s.rootId && s.hostKeyFingerprint);
}

export function sftpDestinationId(rootId: string, name: string): string {
  return `sftp:${rootId}:${name.normalize('NFC').toLowerCase()}`;
}

/**
 * Confirmation is required again whenever the account, a root, or any enabled destination changed.
 * Only destinations actually used by enabled pairs are considered.
 */
export function needsAcknowledgement(c: PersistedConfig): boolean {
  const enabled = c.pairs.filter((p) => p.enabled);
  if (enabled.length === 0) return false;
  const ack = c.acknowledgement;
  if (!ack) return true;
  const known = new Set(ack.destinationIds);
  for (const p of enabled) {
    if (p.target === 'onedrive') {
      if (!c.account || !c.root) continue; // cannot run anyway
      if (ack.userId !== c.account.userId || ack.rootId !== c.root.id) return true;
    } else {
      if (!c.sftp?.rootId) continue;
      if (ack.sftpRootId !== c.sftp.rootId) return true;
    }
    if (!known.has(p.destinationId)) return true;
  }
  return false;
}

/**
 * Folder pairs a Clone covers: all the enabled ones, or just the given one. A single folder must be
 * enabled too: the mirror warning (see needsAcknowledgement) is only asked for enabled folders, so a
 * disabled one may never have been confirmed.
 */
export function pairsToRun(c: PersistedConfig, onlyPairId?: string): PairConfig[] {
  if (onlyPairId === undefined) {
    const enabled = c.pairs.filter((p) => p.enabled);
    if (enabled.length === 0) throw new Error('No enabled folder pairs.');
    return enabled;
  }
  const pair = c.pairs.find((p) => p.id === onlyPairId);
  if (!pair) throw new Error('This folder is no longer configured in Mirror.');
  if (!pair.enabled) throw new Error('Enable this folder before cloning it.');
  return [pair];
}

/** Short name of a pair in progress, logs and summaries: the last component of the source path. */
export function pairLabel(p: PairConfig): string {
  return path.basename(p.sourcePath) || p.sourcePath;
}
