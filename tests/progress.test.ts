/**
 * Progress reporting: what the engine emits during a run, and how the UI turns one event into a bar.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Phase, Progress } from '../src/core/types.js';
import { progressMeter } from '../src/shared/progress.js';
import { makeHarness, makeTempDir } from './helpers.js';

const base: Progress = { phase: 'preparing', itemsDone: 0, itemsTotal: 0, bytesDone: 0, bytesTotal: 0, pairIndex: 0, pairCount: 1 };

describe('progress events (simulated Graph)', () => {
  it('reports measurable progress for folder creation, uploads, verification and deletions', async () => {
    const h = makeHarness();
    const src = await makeTempDir({ 'a.txt': 'A', 'docs/b.txt': 'BB', 'docs/deep/c.txt': 'CCC', 'old/gone.txt': 'x' });
    const pair = await h.pair(src);
    const first: Progress[] = [];
    expect((await h.run([pair], { onProgress: (p) => first.push(p) })).outcome).toBe('completed');

    const of = (events: Progress[], phase: Phase): Progress[] => events.filter((e) => e.phase === phase);
    // Every event names the pair it belongs to, so the UI can show "label (1/1)"; the closing event is run-level.
    expect(first.at(-1)?.phase).toBe('done');
    for (const e of first.filter((x) => x.phase !== 'done' && x.pairId)) expect(e).toMatchObject({ pairId: pair.id, pairLabel: pair.label, pairIndex: 0, pairCount: 1 });

    const mkdirs = of(first, 'creatingFolders');
    expect(mkdirs.map((e) => e.stepDone)).toEqual([0, 1, 2]);
    expect(mkdirs.every((e) => e.stepTotal === 3)).toBe(true);

    const uploads = of(first, 'uploading');
    expect(uploads.every((e) => e.bytesTotal === 7 && e.stepTotal === 4)).toBe(true);
    expect(uploads.at(-1)).toMatchObject({ bytesDone: 7, stepDone: 4 });
    // Bytes never go backwards: the bar only moves forward within a phase.
    for (let i = 1; i < uploads.length; i++) expect(uploads[i]!.bytesDone).toBeGreaterThanOrEqual(uploads[i - 1]!.bytesDone);
    expect(progressMeter(uploads.at(-1)!).fraction).toBe(1);

    const verifying = of(first, 'verifying');
    expect(verifying[0]).toMatchObject({ stepDone: 0, stepTotal: 4 });
    expect(verifying.at(-1)).toMatchObject({ stepDone: 4, stepTotal: 4 });

    // Second run: one folder (with its file) disappears from the source.
    await fs.rm(path.join(src, 'old'), { recursive: true });
    const second: Progress[] = [];
    expect((await h.run([pair], { onProgress: (p) => second.push(p) })).outcome).toBe('completed');
    const deleting = of(second, 'deleting');
    expect(deleting.map((e) => [e.stepDone, e.stepTotal])).toEqual([
      [0, 2],
      [1, 2],
    ]);
    expect(of(second, 'uploading').every((e) => e.bytesTotal === 0 && e.stepTotal === 0)).toBe(true);
  });
});

describe('progressMeter', () => {
  it('is indeterminate while the amount of work is unknown, and shows the engine message', () => {
    expect(progressMeter({ ...base, phase: 'scanningLocal', message: 'Scanning local folder (200 files, 12 folders)' })).toEqual({ detail: 'Scanning local folder (200 files, 12 folders)' });
    expect(progressMeter(base)).toEqual({ detail: '' });
    // Nothing to upload: no fake 0% bar.
    expect(progressMeter({ ...base, phase: 'uploading', stepDone: 0, stepTotal: 0 }).fraction).toBeUndefined();
  });

  it('measures uploads in bytes and adds the file count', () => {
    const m = progressMeter({ ...base, phase: 'uploading', bytesDone: 512 * 1024, bytesTotal: 2 * 1024 * 1024, stepDone: 3, stepTotal: 10 });
    expect(m.fraction).toBe(0.25);
    expect(m.detail).toBe('512 KB / 2.0 MB · 3 / 10 files');
  });

  it('measures the counted phases in items', () => {
    expect(progressMeter({ ...base, phase: 'verifying', stepDone: 5, stepTotal: 20 })).toEqual({ fraction: 0.25, detail: '5 / 20 files' });
    expect(progressMeter({ ...base, phase: 'creatingFolders', stepDone: 1, stepTotal: 4 })).toEqual({ fraction: 0.25, detail: '1 / 4 folders' });
    expect(progressMeter({ ...base, phase: 'deleting', stepDone: 2, stepTotal: 2 })).toEqual({ fraction: 1, detail: '2 / 2 items' });
  });

  it('never exceeds 100%', () => {
    expect(progressMeter({ ...base, phase: 'uploading', bytesDone: 30, bytesTotal: 20 })).toEqual({ fraction: 1, detail: '20 B / 20 B' });
    expect(progressMeter({ ...base, phase: 'hashing', stepDone: 9, stepTotal: 4 })).toEqual({ fraction: 1, detail: '4 / 4 files' });
  });
});
