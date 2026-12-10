/**
 * How one progress event is presented by the progress bar. Pure functions shared by the UI and the
 * tests; keep this file free of Node/Electron/DOM imports.
 */
import type { Progress } from '../core/types.js';

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

export interface ProgressMeter {
  /** 0..1 when the current phase has a known amount of work; undefined while it cannot be measured. */
  fraction?: number;
  /** Short text shown next to the bar, e.g. "12.3 MB / 29.0 MB · 34 / 120 files". */
  detail: string;
}

const STEP_UNIT: Partial<Record<Progress['phase'], string>> = {
  hashing: 'files',
  creatingFolders: 'folders',
  uploading: 'files',
  verifying: 'files',
  deleting: 'items',
};

/** What the progress bar shows for one progress event: bytes for uploads, item counts for the other counted phases. */
export function progressMeter(p: Progress): ProgressMeter {
  const clamp = (v: number): number => Math.max(0, Math.min(1, v));
  const stepTotal = p.stepTotal ?? 0;
  const stepDone = Math.min(p.stepDone ?? 0, stepTotal);
  const steps = stepTotal > 0 ? `${stepDone} / ${stepTotal} ${STEP_UNIT[p.phase] ?? 'items'}` : '';
  if (p.phase === 'uploading' && p.bytesTotal > 0) {
    const bytes = `${formatBytes(Math.min(p.bytesDone, p.bytesTotal))} / ${formatBytes(p.bytesTotal)}`;
    return { fraction: clamp(p.bytesDone / p.bytesTotal), detail: steps ? `${bytes} · ${steps}` : bytes };
  }
  if (stepTotal > 0) return { fraction: clamp(stepDone / stepTotal), detail: steps };
  return { detail: p.message ?? '' };
}
