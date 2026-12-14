import { describe, expect, it } from 'vitest';
import { menuPlacement } from './Menu';

const view = { w: 1000, h: 800 };
const list = { w: 300, h: 200 };
const at = (left: number, top = 100) => ({ left, right: left + 60, top, bottom: top + 24 });

describe('where a menu opens', () => {
  it('under its trigger, right-aligned with it', () => {
    expect(menuPlacement(at(600), list, view)).toEqual({ top: 130, right: 340 });
  });

  it('left-aligned with a trigger near the left edge, inside the screen', () => {
    // the commit type chip of the Code studio's source control, next to the activity bar
    const p = menuPlacement(at(50), list, view);
    expect(view.w - p.right - list.w).toBe(50);
  });

  it('inside the screen when it is wider than the room on either side', () => {
    const p = menuPlacement(at(20), { w: 980, h: 200 }, view);
    expect(view.w - p.right - 980).toBeGreaterThanOrEqual(6);
    expect(p.right).toBeGreaterThanOrEqual(6);
  });

  it('above its trigger when it would run off the bottom', () => {
    expect(menuPlacement(at(600, 700), list, view).top).toBe(700 - 6 - 200);
  });
});
