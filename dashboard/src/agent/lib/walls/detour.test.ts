import { describe, expect, it } from "vitest";
import { detour } from "./detour";

const routers = "traefik.http.routers.shop-1-web", services = "traefik.http.services.shop-1-web";

describe("the detour of a page", () => {
  it("has the same rules, comes first, and leads straight to the new address", () => {
    expect(detour({
      "com.docker.compose.project": "shop", "traefik.enable": "true", "traefik.docker.network": "dokploy-network",
      [`${routers}.rule`]: "Host(`shop.test`)", [`${routers}.entrypoints`]: "websecure", [`${routers}.service`]: "shop-1-web", [`${routers}.tls.certresolver`]: "letsencrypt",
      [`${routers}.middlewares`]: "auth@file", [`${services}.loadbalancer.server.port`]: "3000", "traefik.http.middlewares.strip.stripprefix.prefixes": "/x",
    }, "10.0.3.7")).toEqual({
      "traefik.enable": "true",
      [`${routers}-detour.rule`]: "Host(`shop.test`)", [`${routers}-detour.priority`]: "1000017", [`${routers}-detour.entrypoints`]: "websecure", [`${routers}-detour.tls.certresolver`]: "letsencrypt",
      [`${routers}-detour.service`]: "shop-1-web-detour", [`${routers}-detour.middlewares`]: "auth@file", [`${services}-detour.loadbalancer.server.url`]: "http://10.0.3.7:3000",
    });
  });

  it("keeps the order of pages under one name, and what is defined elsewhere", () => {
    const labels = detour({
      "traefik.http.routers.a.rule": "Host(`x`)", "traefik.http.routers.b.rule": "Host(`x`) && PathPrefix(`/api`)", "traefik.http.routers.c.rule": "Host(`x`)", "traefik.http.routers.c.priority": "500",
      "traefik.http.routers.a.service": "api@internal", "traefik.http.services.s.loadbalancer.server.port": "443", "traefik.http.services.s.loadbalancer.server.scheme": "https",
    }, "10.0.3.7");
    expect(["a", "b", "c"].map((name) => labels[`traefik.http.routers.${name}-detour.priority`])).toEqual(["1000009", "1000031", "1000500"]);
    expect(labels["traefik.http.routers.a-detour.service"]).toBe("api@internal");
    // The router refuses a scheme next to a full address.
    expect(Object.entries(labels).filter(([label]) => label.includes("services"))).toEqual([["traefik.http.services.s-detour.loadbalancer.server.url", "https://10.0.3.7:443"]]);
  });
});
