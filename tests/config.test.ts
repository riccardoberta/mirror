/**
 * Which folder pairs a Clone covers (all the enabled ones, or a single one).
 */
import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { CONFIG_VERSION, ConfigStore, DEFAULT_SETTINGS, type PersistedConfig, pairLabel, pairsToRun } from '../src/main/config.js';
import { excludeNamesToText, textToExcludeNames } from '../src/shared/excludeNames.js';
import { DEFAULT_EXCLUDE_NAMES } from '../src/core/types.js';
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
    expect(c.settings.excludeNames.slice(0, 3)).toEqual(['.DS_Store', 'Thumbs.db', 'node_modules']);
    expect(c.settings.excludeNames.filter((n) => n === 'node_modules')).toHaveLength(1);
    expect(c.version).toBe(CONFIG_VERSION);
  });

  it('keeps a list from which node_modules was removed later', async () => {
    const c = await load({ version: CONFIG_VERSION, settings: { excludeNames: ['.DS_Store'] }, pairs: [] });
    expect(c.settings.excludeNames).toEqual(['.DS_Store']);
  });

  it('gets back the Finder icon file that saving the Settings had turned into "Icon"', async () => {
    const c = await load({ version: 2, settings: { excludeNames: ['.DS_Store', 'Icon', 'node_modules'] }, pairs: [] });
    expect(c.settings.excludeNames.slice(0, 3)).toEqual(['.DS_Store', 'Icon\r', 'node_modules']);
    // Left alone when both are listed, and in a configuration saved by this version.
    expect((await load({ version: 2, settings: { excludeNames: ['Icon', 'Icon\r'] }, pairs: [] })).settings.excludeNames.slice(0, 2)).toEqual(['Icon', 'Icon\r']);
    expect((await load({ version: CONFIG_VERSION, settings: { excludeNames: ['Icon'] }, pairs: [] })).settings.excludeNames).toEqual(['Icon']);
  });

  it('adds the folders that only tools write to a configuration saved before they were excluded, once', async () => {
    const c = await load({ version: 3, settings: { excludeNames: ['.DS_Store', 'node_modules', '.gradle'] }, pairs: [] });
    expect(c.settings.excludeNames.slice(0, 3)).toEqual(['.DS_Store', 'node_modules', '.gradle']);
    for (const n of ['__pycache__', '.pytest_cache', '.dart_tool', 'DerivedData']) expect(c.settings.excludeNames).toContain(n);
    expect(c.settings.excludeNames.filter((n) => n === '.gradle')).toHaveLength(1);
    expect(c.settings.skipDerivedFolders).toBe(true);
    // A later removal by the user is respected.
    const later = await load({ version: CONFIG_VERSION, settings: { excludeNames: ['.DS_Store'], skipDerivedFolders: false }, pairs: [] });
    expect(later.settings.excludeNames).toEqual(['.DS_Store']);
    expect(later.settings.skipDerivedFolders).toBe(false);
  });

  it('excludes node_modules in a new configuration', () => {
    expect(DEFAULT_SETTINGS.excludeNames).toContain('node_modules');
  });
});

describe('excluded names in the Settings field', () => {
  // What a text field does to its value: a carriage return becomes a line break.
  const throughTextField = (text: string): string => text.replace(/\r\n?/g, '\n');

  it('survive being shown and saved, the name ending with a carriage return included', () => {
    expect(DEFAULT_EXCLUDE_NAMES).toContain('Icon\r');
    expect(textToExcludeNames(throughTextField(excludeNamesToText(DEFAULT_EXCLUDE_NAMES)))).toEqual(DEFAULT_EXCLUDE_NAMES);
  });

  it('shows the carriage return as \\r and reads it back', () => {
    expect(excludeNamesToText(['.DS_Store', 'Icon\r'])).toBe('.DS_Store\nIcon\\r');
    expect(textToExcludeNames('.DS_Store\nIcon\\r\n\nThumbs.db\n')).toEqual(['.DS_Store', 'Icon\r', 'Thumbs.db']);
  });

  it('keeps names as typed, spaces included', () => {
    expect(textToExcludeNames(' my folder \r\nIcon')).toEqual([' my folder ', 'Icon']);
  });
});
