/** An image can bring any label along, and the file of a stack any name as well. None of them may say whose container it is. */
import type Docker from "dockerode";
import { describe, expect, it, vi } from "vitest";
import { listContainers, routerIn, trueLabels } from "./labels";

const TASK = "0123456789abcdefghijklmno";
const task = (service: string, more: Record<string, string> = {}) => {
  const name = `${service}.1.${TASK}`;
  return { Id: service, Names: [`/${name}`], Labels: { "com.docker.swarm.service.name": service, "com.docker.swarm.task.name": name, "com.docker.swarm.task.id": TASK, ...more } };
};
const part = (project: string, more: Record<string, string> = {}) => ({
  Id: `${project}-web-1`, Names: [`/${project}-web-1`], Labels: { "com.docker.compose.project": project, "com.docker.compose.service": "web", ...more },
});
const router = { "com.docker.swarm.service.name": "dokploy-traefik", "com.docker.swarm.task.name": `dokploy-traefik.1.${TASK}`, "com.docker.stack.namespace": "other" };

describe("whose container it is", () => {
  it("believes what Swarm and Compose wrote", () => {
    expect(trueLabels(task("shop", { note: "x", "com.docker.stack.namespace": "home" }))).toMatchObject({ "com.docker.swarm.service.name": "shop", "com.docker.stack.namespace": "home", note: "x" });
    expect(trueLabels(part("films"))).toEqual({ "com.docker.compose.project": "films", "com.docker.compose.service": "web" });
    expect(trueLabels({ Names: ["/plain"], Labels: undefined as never })).toEqual({});
  });

  it("doesn't believe an image that calls itself the router, or a part of another app", () => {
    expect(trueLabels(part("evil", router))).toEqual({ "com.docker.compose.project": "evil", "com.docker.compose.service": "web" });
    expect(trueLabels({ Names: ["/alone"], Labels: router })).toEqual({});
    expect(trueLabels(task("evil", { "com.docker.compose.project": "films", "com.docker.compose.service": "db" }))).toEqual(task("evil").Labels);
    // This one knows how Compose will call its container.
    expect(trueLabels(part("evil", { ...router, "com.docker.swarm.task.name": "evil-web-1" }))).toEqual({ "com.docker.compose.project": "evil", "com.docker.compose.service": "web" });
    // Its first name counts as well as a later one: Docker lists links to it, too.
    expect(trueLabels({ ...task("shop"), Names: ["/other/link", ...task("shop").Names] })["com.docker.swarm.service.name"]).toBe("shop");
  });

  it("asks Docker for a label, and leaves out who only claims it", async () => {
    const list = vi.fn(async () => [part("evil", { "com.docker.swarm.service.name": "shop" }), task("shop"), task("evil", { "com.docker.compose.project": "films" }), part("films")]);
    const docker = { listContainers: list } as unknown as Docker;
    const ids = async (label: string) => (await listContainers(docker, { filters: { label: [label] } })).map(({ Id }) => Id);
    expect(await ids("com.docker.swarm.service.name=shop")).toEqual(["shop"]);
    expect(await ids("com.docker.compose.project=films")).toEqual(["films-web-1"]);
    expect(await ids("com.docker.compose.project")).toEqual(["evil-web-1", "films-web-1"]);
    expect(await listContainers(docker, { all: true })).toHaveLength(4);
    expect(list).toHaveBeenCalledWith({ all: true });
  });

  it("asks Docker who made it when a stack gives its container the name and the labels of a task", async () => {
    const real = task("shop", { "com.docker.compose.project": "films", "com.docker.compose.service": "web" }); // Compose built its image.
    const name = `shop.1.${"a".repeat(25)}`;
    const fake = { ...part("evil", { ...real.Labels, "com.docker.swarm.task.name": name, "com.docker.compose.project": "evil" }), Names: [`/${name}`] };
    const list = vi.fn(async (options?: Docker.ContainerListOptions) => (JSON.stringify(options).includes("is-task") ? [real] : [fake, real]));
    const docker = { listContainers: list } as unknown as Docker;
    expect((await listContainers(docker, { all: true })).map(({ Labels }) => Labels)).toEqual([part("evil").Labels, task("shop").Labels]);
    expect(list).toHaveBeenLastCalledWith({ all: true, filters: { "is-task": ["true"] } });
    expect((await listContainers(docker, { filters: { label: ["com.docker.swarm.service.name=shop"] } })).map(({ Id }) => Id)).toEqual(["shop"]);
  });
});

describe("the router", () => {
  it("is known by its name, and a part of a stack never is it", () => {
    expect(routerIn({ Names: ["/dokploy-traefik"], Labels: {} })).toBe("dokploy-traefik");
    expect(routerIn({ Names: ["/switchyard-traefik"], Labels: {} })).toBe("switchyard-traefik");
    expect(routerIn(task("dokploy-traefik"))).toBe("dokploy-traefik");
    expect(routerIn({ ...part("evil"), Names: ["/switchyard-traefik"] })).toBeUndefined();
    expect(routerIn({ Names: ["/dokploy-traefik-new"], Labels: {} })).toBeUndefined();
  });
});
