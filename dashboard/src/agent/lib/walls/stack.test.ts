import { describe, expect, it } from "vitest";
import { foreignIn, forgetOurNetworks, leadTo, oursIn, partsOf } from "./stack";

const shop = `
services:
  web:
    image: shop
  api:
    image: api
  db:
    image: postgres
`;

describe("which part of a stack belongs behind the wall", () => {
  it("leaves a stack alone that keeps to itself", () => {
    expect(partsOf(shop, [])).toEqual([]);
  });

  it("puts the part with an address behind the wall, and lets all parts keep meeting", () => {
    expect(partsOf(shop, ["web"])).toEqual([
      { name: "web", wall: true, inner: true },
      { name: "api", wall: false, inner: true },
      { name: "db", wall: false, inner: true },
    ]);
  });

  it("needs no meeting place for a single part", () => {
    expect(partsOf("services:\n  web:\n    image: x\n", ["web"])).toEqual([{ name: "web", wall: true, inner: false }]);
  });

  it("sees the shared network under any name", () => {
    const file = (networks: string) => `services:\n  web:\n    image: x\n    networks: [front]\n  db:\n    image: y\n    networks: [back]\nnetworks:\n  back: {}\n  front:\n${networks}`;
    for (const networks of ["    external: true\n    name: dokploy-network\n", "    external:\n      name: dokploy-network\n", "    name: dokploy-network\n"]) {
      expect(partsOf(file(networks), [])).toEqual([{ name: "web", wall: true, inner: false }]);
    }
    expect(partsOf(file("    external: true\n"), [])).toEqual([]);
  });

  it("sees it as the network that parts are on without saying so", () => {
    expect(partsOf(`${shop}networks:\n  default:\n    external: true\n    name: dokploy-network\n`, [])).toEqual([
      { name: "web", wall: true, inner: true }, { name: "api", wall: true, inner: true }, { name: "db", wall: true, inner: true },
    ]);
  });

  it("keeps parts apart that the file keeps apart", () => {
    const file = "services:\n  web:\n    networks: [front, back]\n  db:\n    networks: [back]\n  jobs:\n    networks: { default: {}, back: {} }\nnetworks:\n  front: {}\n  back: { internal: true }\n";
    // Dokploy puts the one with an address on the stack's own network as well.
    expect(partsOf(file, ["web"])).toEqual([{ name: "web", wall: true, inner: true }, { name: "jobs", wall: false, inner: true }]);
  });

  it("leaves a part alone that brings its own kind of network", () => {
    const file = "services:\n  vpn:\n    network_mode: host\n  web:\n    network_mode: service:vpn\n  page: {}\n";
    expect(partsOf(file, ["vpn", "web", "page"])).toEqual([{ name: "page", wall: true, inner: false }]);
  });

  it("knows its own work again when it reads what Dokploy made of the file", () => {
    const file = `services:
  web:
    networks: [switchyard-stack-c, switchyard-wall-p]
  db:
    networks: [switchyard-stack-c]
networks:
  switchyard-stack-c: { external: true }
  switchyard-wall-p: { external: true }
`;
    expect(partsOf(file, [])).toEqual([{ name: "web", wall: true, inner: true }, { name: "db", wall: false, inner: true }]);
  });

  it("says so when it can't read a file", () => {
    for (const file of ["", "services:", "a: [", "just words", "services: [web]"]) expect(partsOf(file, ["web"])).toBeNull();
  });
});

describe("a file that knows the shared network under a name of its own", () => {
  const file = `# my shop
services:
  web:
    image: x
    container_name: dokploy-network
    networks:
      - front # the pages
networks:
  front:
    external: true
    name: "dokploy-network" # shared
volumes: {}
`;

  it("leads somewhere else, and back, without another change", () => {
    const walled = leadTo(file, "switchyard-wall-p");
    expect(walled).toBe(file.replace('name: "dokploy-network"', "name: switchyard-wall-p"));
    expect(leadTo(walled, "dokploy-network")).toBe(file.replace('"dokploy-network"', "dokploy-network"));
    // Copied from another project.
    expect(leadTo(walled, "switchyard-wall-q")).toContain("name: switchyard-wall-q #");
  });

  it("changes nothing where Dokploy finds the network by its name", () => {
    const plain = "services:\n  web:\n    networks: [dokploy-network]\nnetworks:\n  dokploy-network:\n    external: true\n";
    expect(leadTo(plain, "switchyard-wall-p")).toBe(plain);
    expect(leadTo(shop, "switchyard-wall-p")).toBe(shop);
    expect(leadTo("a: [", "switchyard-wall-p")).toBe("a: [");
  });

  it("also in one line, and at the end of the file", () => {
    expect(leadTo("services: { web: { networks: [n] } }\nnetworks: { n: { external: true, name: dokploy-network } }", "switchyard-wall-p"))
      .toContain("name: switchyard-wall-p }");
  });
});

describe("a file that names a network of somebody else", () => {
  const file = (networks: string) => `services: { web: { image: x } }\nnetworks: ${networks}\n`;

  it("is found out, under whatever name it uses it", () => {
    expect(foreignIn(file("{ switchyard-wall-q: { external: true }, a: { name: switchyard-core, external: true }, b: { external: { name: switchyard-stack-z } } }"), ["switchyard-wall-p"]))
      .toEqual(["switchyard-wall-q", "switchyard-core", "switchyard-stack-z"]);
  });

  it("isn't one that names its own, the shared one, or something that isn't ours", () => {
    expect(foreignIn(file("{ switchyard-wall-p: { external: true }, dokploy-network: { external: true }, home: { external: true }, inner: }"), ["switchyard-wall-p"])).toEqual([]);
    // Only called like that inside the file: Docker gives it the name of the stack in front.
    expect(foreignIn(file("{ switchyard-wall-q: }"), [])).toEqual([]);
    expect(foreignIn("a: [", [])).toEqual([]);
  });
});

describe("a part that is called like one of Switchyard's own", () => {
  it("is found out, wherever the file says so", () => {
    expect(oursIn(`services:
  switchyard: { image: a }
  a: { container_name: switchyard-traefik }
  b: { hostname: DOKPLOY-postgres }
  c: { networks: { default: { aliases: [web, tasks.dokploy] } } }
  d: { container_name: dokploy-redis, networks: [default] }
`)).toEqual(["switchyard", "switchyard-traefik", "DOKPLOY-postgres", "tasks.dokploy", "dokploy-redis"]);
  });

  it("isn't one that only sounds like it: the catalogue has some", () => {
    expect(oursIn("services: { dokploy-monitoring: { image: a }, my-switchyard: { image: b, networks: { default: } }, db: }")).toEqual([]);
    expect(oursIn("a: [")).toEqual([]);
  });
});

describe("the file of a copy", () => {
  it("doesn't lead to the networks of the original", () => {
    const file = {
      services: {
        web: { networks: { "switchyard-stack-c1": { aliases: ["w"] }, "switchyard-wall-p1": {}, own: {} } }, db: { networks: ["switchyard-stack-c1"] }, api: { networks: ["front"] }, plain: {},
      },
      networks: { "switchyard-stack-c1": { external: true, name: "switchyard-stack-c1" }, "switchyard-wall-p1": { external: true }, front: { external: true, name: "switchyard-wall-p1" }, own: { external: true, name: "somebody" } },
    };
    forgetOurNetworks(file);
    expect(file).toEqual({
      services: { web: { networks: { default: { aliases: ["w"] }, "dokploy-network": {}, own: {} } }, db: { networks: ["default"] }, api: { networks: ["dokploy-network"] }, plain: {} },
      networks: { own: { external: true, name: "somebody" }, "dokploy-network": { external: true } },
    });
  });
});
