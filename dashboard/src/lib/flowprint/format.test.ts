import { expect, it } from "vitest";
import { duration, percent } from "./format";
import { HOUR } from "./types";

it("reserves the endpoints for exact zero and full coverage", () => {
  expect(percent(0, 1)).toBe("0%");
  expect(percent(1, 1)).toBe("100%");
  expect(percent(1, 5000)).toBe("<0.1%");
  expect(percent(4999, 5000)).toBe(">99.9%");
  expect(percent(908, 1248)).toBe("72.8%");
});

it("keeps short intervals and round-hour boundaries readable", () => {
  expect(duration(0.5)).toBe("<1ms");
  expect(duration(6_000)).toBe("6s");
  expect(duration(HOUR - 1000)).toBe("1h");
  expect(duration(HOUR + 40_000)).toBe("1h 1m");
});
