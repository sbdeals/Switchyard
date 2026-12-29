import { expect, it } from "vitest";
import { newerVersions } from "./engines";

it.each([
  ["redis", "7", []],
  ["redis", "6", ["7"]],
  ["redis", "6.2-alpine", ["7", "6"]], // The newest 6 can open the data of 6.2.
  ["redis", "8", []],
  ["redis", "latest", []],
  ["mysql", "8", []],
  ["mysql", "8.4", []],
  ["mysql", "8.0", ["8.4"]],
  ["mysql", "8.0.36", ["8.4", "8.0"]],
  ["mysql", "5.7", ["8.4", "8.0"]],
  ["mongo", "5.0", ["6"]],
  ["mongo", "6", ["7"]],
  ["mongo", "7", ["8.0"]],
  ["mongo", "8.0", ["8"]],
  ["mongo", "8", []],
  ["mariadb", "10.11.6-jammy", ["11", "10"]],
] as const)("%s %s can only change to a version that opens its data", (engine, current, versions) => {
  expect(newerVersions(engine, current)).toEqual(versions);
});
