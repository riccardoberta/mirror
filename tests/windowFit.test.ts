/**
 * How tall the window is for a given height of its content.
 */
import { describe, expect, it } from 'vitest';
import { MIN_WINDOW_HEIGHT, fitWindowHeight } from '../src/shared/windowFit.js';

describe('fitWindowHeight', () => {
  it('follows the content between the minimum and the height of the screen', () => {
    expect(fitWindowHeight(703.2, 1000)).toBe(704);
    expect(fitWindowHeight(805, 1000) - fitWindowHeight(754, 1000)).toBe(51); // one more folder row
  });

  it('never goes below the minimum, however few folders there are', () => {
    expect(fitWindowHeight(380, 1000)).toBe(MIN_WINDOW_HEIGHT);
  });

  it('stops at the height of the screen: the folder list scrolls from there on', () => {
    expect(fitWindowHeight(2600, 1000)).toBe(1000);
    expect(fitWindowHeight(2600, 999.5)).toBe(999);
  });

  it('keeps the minimum on a screen shorter than it, and for a height that is not a number', () => {
    expect(fitWindowHeight(900, 400)).toBe(MIN_WINDOW_HEIGHT);
    expect(fitWindowHeight(Number.NaN, 1000)).toBe(MIN_WINDOW_HEIGHT);
  });
});
