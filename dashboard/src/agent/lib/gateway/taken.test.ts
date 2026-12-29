/** Docker lets two things in one network have the same name, and then sends every second question to the wrong one. */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { takenIn, type Known } from "./taken";

const SHARED = "dokploy-network";
const known = (appName: string, part: string | null = null, ...networks: string[]): Known => ({ appName, part, networks });
const HERE = [
  known("orders-db-7anqfp", null, "switchyard-wall-a"), known("shop-6avhh7", null, SHARED), known("own-thing", null, SHARED), known("elsewhere", null, "bridge"),
  known("films-x1", "web", SHARED, "films-x1_default"), known("films-x1", "db", "films-x1_default"), known("notes-y2", "app", SHARED),
];
const names = (part: string, { page, rest = "", all = HERE }: { page?: string; rest?: string; all?: Known[] } = {}) => takenIn(`services:\n  ${part}\n${rest}`, all, page);

describe("names that lead to something else already", () => {
  it("are those of the programs behind Switchyard, wherever the file has them", () => {
    expect(takenIn("services: { dokploy: { image: a }, switchyard-voice: { image: b }, switchyards: { image: c } }", [])).toEqual(["dokploy", "switchyard-voice"]);
    expect(names("web: { container_name: switchyard-door }")).toEqual(["switchyard-door"]);
    expect(names("web: { hostname: dokploy-redis }")).toEqual(["dokploy-redis"]);
    expect(names("web: { networks: { default: { aliases: [ fine, tasks.dokploy, Dokploy-Postgres ] } } }")).toEqual(["tasks.dokploy", "Dokploy-Postgres"]);
    expect(names("web: { volumes: [ 'x:/x' ] }", { rest: "volumes: { x: { external: true, name: switchyard-data }, dokploy-postgres: { external: true }, dokploy: }" })).toEqual(["switchyard-data", "dokploy-postgres"]);
    expect(names("web: { volumes_from: [ 'container:switchyard' ], network_mode: 'container:dokploy' }")).toEqual(["dokploy", "switchyard"]);
  });

  it("are those of every other app: a database would give its visitors to somebody else", () => {
    for (const part of ["orders-db-7anqfp: {}", "db: { hostname: Orders-DB-7anqfp }", "db: { container_name: orders-db-7anqfp }", "db: { networks: { default: { aliases: [ orders-db-7anqfp ] } } }", "db: { hostname: tasks.shop-6avhh7 }"]) {
      expect(names(part), part).toHaveLength(1);
    }
    expect(names("db: { hostname: films-x1-db-1 }")).toEqual(["films-x1-db-1"]);
    // Docker gives such names to its own tasks only.
    expect(names("db: { container_name: any.1.0123456789abcdefghijklmno }")).toEqual(["any.1.0123456789abcdefghijklmno"]);
    // Nobody finds that one by its name, and these are only like others.
    expect(names("elsewhere: { hostname: films }")).toEqual([]);
    expect(names("own-thing-more: { hostname: films-x1-dbs-1 }")).toEqual([]);
  });

  it("are the parts of another stack, where both meet", () => {
    // The page of films looks for its own db, and this one would answer.
    expect(names("db: { image: a }", { page: "db" })).toEqual(["db"]);
    expect(names("site: { hostname: db }", { page: "site" })).toEqual(["db"]);
    expect(names("db: { networks: [ dokploy-network ] }")).toEqual(["db"]);
    expect(names("db: { networks: [ meet ] }", { rest: "networks: { meet: { name: dokploy-network, external: true } }" })).toEqual(["db"]);
    expect(names("db: { networks: [ '${ANY}' ] }")).toEqual(["db"]);
    // It keeps to itself.
    expect(names("db: { image: a }")).toEqual([]);
    expect(names("site: { image: a }\n  db: { image: b }", { page: "site" })).toEqual([]);
    // The page of this one looks for its own web, and films would answer.
    expect(names("site: { image: a }\n  web: { image: b }", { page: "site" })).toEqual(["web"]);
    // Two pages of one name: neither has anybody who looks for it there.
    expect(names("app: { image: a }\n  store: { image: b }", { page: "app" })).toEqual([]);
  });

  it("isn't stopped by a file that is odd", () => {
    expect(takenIn("services: { a: null, b: { networks: 3, volumes_from: x } }\nnetworks: 1\nvolumes: [ a ]", HERE)).toEqual([]);
  });
});
