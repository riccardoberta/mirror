/**
 * Which folder pairs a Clone covers (all the enabled ones, or a single one).
 */
import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { CONFIG_VERSION, ConfigStore, DEFAULT_SETTINGS, type PersistedConfig, pairLabel, pairsToRun } from '../src/main/config.js';
import { makeTempDir } from './helpers.js';
import type { PairConfig } from '../src/shared/ipc.js';

const pair = (id: string, enabled: boolean): PairConfig => ({ id, sourcePath: `/Users/me/${id}`, target: 'sftp', destinationName: id, destinationId: `sftp:root:${id.toLowerCase()}`, enabled });
const config = (...pairs: PairConfig[]): PersistedConfig => ({ version: CONFIG_VERSION, settings: { ...DEFAULT_SETTINGS }, pairs });

describe('pairsToRun', () => {
  const c = config(pair('Documenti', true), pair('Acquisti', false), pair('Carriera', true));

  it('covers every enabled folder when no folder is named', () => {
    expect(pairsToRun(c).map((p) => p.id)).toEqual(['Documenti', 'Carriera']);
  });

  it('covers only the named folder', () => {
    expect(pairsToRun(c, 'Carriera').map((p) => p.id)).toEqual(['Carriera']);
  });

  it('refuses a disabled folder: its destination may never have been confirmed', () => {
    expect(() => pairsToRun(c, 'Acquisti')).toThrow('Enable this folder before cloning it.');
  });

  it('refuses a folder that is not configured, and a run with nothing enabled', () => {
    expect(() => pairsToRun(c, 'Gone')).toThrow('This folder is no longer configured in Mirror.');
    expect(() => pairsToRun(config(pair('Acquisti', false)))).toThrow('No enabled folder pairs.');
  });

  it('labels a pair with the last component of its source path', () => {
    expect(pairLabel(pair('Documenti', true))).toBe('Documenti');
    expect(pairLabel({ ...pair('x', true), sourcePath: '/Volumes/Disk/Lavoro/' })).toBe('Lavoro');
  });
});

describe('configuration saved by an earlier version', () => {
  const load = async (saved: unknown): Promise<PersistedConfig> => {
    const file = path.join(await makeTempDir(), 'config.json');
    await fs.writeFile(file, JSON.stringify(saved));
    const store = new ConfigStore(file);
    await store.load();
    return store.get();
  };

  it('gets node_modules added once to its excluded names', async () => {
    const c = await load({ version: 1, settings: { excludeNames: ['.DS_Store', 'Thumbs.db'] }, pairs: [] });
    expect(c.settings.excludeNames).toEqual(['.DS_Store', 'Thumbs.db', 'node_modules']);
    expect(c.version).toBe(CONFIG_VERSION);
  });

  it('keeps a list from which node_modules was removed later', async () => {
    const c = await load({ version: CONFIG_VERSION, settings: { excludeNames: ['.DS_Store'] }, pairs: [] });
    expect(c.settings.excludeNames).toEqual(['.DS_Store']);
  });

  it('excludes node_modules in a new configuration', () => {
    expect(DEFAULT_SETTINGS.excludeNames).toContain('node_modules');
  });
});
