/**
 * Height of the window for a given height of its content. Pure, shared by the main process and the
 * tests; keep this file free of Node/Electron/DOM imports.
 */

/** The window is never shorter than this (also its minimum when resized by hand). */
export const MIN_WINDOW_HEIGHT = 540;

/**
 * The window is as tall as its content, between the minimum and the height available on the screen.
 * Content taller than that does not fit: the folder list scrolls inside the window.
 */
export function fitWindowHeight(contentHeight: number, available: number, min = MIN_WINDOW_HEIGHT): number {
  const max = Math.max(min, Math.floor(available));
  if (!Number.isFinite(contentHeight)) return min;
  return Math.max(min, Math.min(max, Math.ceil(contentHeight)));
}
