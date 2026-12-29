import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BY_HAND } from "./backup/by-hand";
import { FOR_CUSTOMERS, reachOf } from "./who-opens";

it.each([
  ["computer", ["bakery.localhost", "localhost", "127.0.0.1", "[::1]", "bakery-1a2b3c-127-0-0-1.sslip.io", "bakery.127.0.0.1.traefik.me"]],
  ["home", ["bakery-1a2b3c-192-168-1-20.sslip.io", "nas", "nas.fritz.box", "films.home.arpa", "10.0.0.5"]],
  ["internet", ["bakery.example.com", "bakery-1a2b3c-203-0-113-7.sslip.io", "203.0.113.7", "bakery-127-0-0-1.example.com", "shop.203.0.113.127.sslip.io"]],
] as const)("knows which addresses open for the %s", (reach, hosts) => {
  expect(hosts.map(reachOf)).toEqual(hosts.map(() => reach));
});

it.each([FOR_CUSTOMERS, BY_HAND])("links to an existing section of the Agent guide at %s", (link) => {
  const [, file, part] = /docs\/agent\/([\w-]+\.md)#([\w-]+)$/.exec(link)!;
  const guide = readFileSync(new URL(`../../../../docs/agent/${file}`, import.meta.url), "utf8");
  const headings = [...guide.matchAll(/^#+ (.+)$/gm)].map(([, text]) => text.toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"));
  expect(headings).toContain(part);
});
