import { describe, expect, it } from "vitest";
import { bringIntoView, nextTabIndex } from "./tab-navigation";

describe("nextTabIndex", () => {
  it("moves in either direction and wraps at the ends", () => {
    expect(nextTabIndex("ArrowRight", 1, 3)).toBe(2);
    expect(nextTabIndex("ArrowLeft", 1, 3)).toBe(0);
    expect(nextTabIndex("ArrowRight", 2, 3)).toBe(0);
    expect(nextTabIndex("ArrowLeft", 0, 3)).toBe(2);
  });

  it("jumps to the first and last tabs", () => {
    expect(nextTabIndex("Home", 2, 4)).toBe(0);
    expect(nextTabIndex("End", 1, 4)).toBe(3);
  });

  it("leaves Tab, vertical arrows, and activation keys to the browser", () => {
    for (const key of ["Tab", "ArrowUp", "ArrowDown", "Enter", " ", "Escape"]) {
      expect(nextTabIndex(key, 1, 3)).toBeNull();
    }
  });

  it("keeps a single tab selected and ignores unavailable tab lists", () => {
    for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
      expect(nextTabIndex(key, 0, 1)).toBe(0);
      expect(nextTabIndex(key, 0, 0)).toBeNull();
      expect(nextTabIndex(key, -1, 3)).toBeNull();
      expect(nextTabIndex(key, 3, 3)).toBeNull();
    }
  });
});

describe("bringIntoView", () => {
  /** A row of tabs 100 wide each, of which 300 can be seen, starting 20 from the left edge of the window. */
  function shown(tab: number, scrolled = 0) {
    const row = { offsetLeft: 20, clientWidth: 300, scrollLeft: scrolled };
    bringIntoView({ offsetLeft: 20 + tab * 100, offsetWidth: 100, parentElement: row } as unknown as HTMLElement);
    return row.scrollLeft;
  }

  it("moves the row when the open tab lies beyond its edge", () => {
    expect(shown(6)).toBe(500);
    expect(shown(2, 250)).toBe(100);
  });

  it("leaves the row where it is while the open tab can be seen", () => {
    expect(shown(0)).toBe(0);
    expect(shown(2)).toBe(0);
    expect(shown(4, 250)).toBe(250);
  });

  it("does nothing for a tab that just went away", () => {
    expect(() => bringIntoView(null)).not.toThrow();
  });
});
