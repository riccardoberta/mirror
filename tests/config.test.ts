/**
 * Which folder pairs a Clone covers (all the enabled ones, or a single one).
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type PersistedConfig, pairLabel, pairsToRun } from '../src/main/config.js';
import type { PairConfig } from '../src/shared/ipc.js';

const pair = (id: string, enabled: boolean): PairConfig => ({ id, sourcePath: `/Users/me/${id}`, target: 'sftp', destinationName: id, destinationId: `sftp:root:${id.toLowerCase()}`, enabled });
const config = (...pairs: PairConfig[]): PersistedConfig => ({ version: 1, settings: { ...DEFAULT_SETTINGS }, pairs });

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
