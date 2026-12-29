/**
 * Whose container is it? Docker gives each container the labels of its image,
 * too, and the file of a stack chooses names as well. So an app can call itself
 * the router, which stands in the network of every project, or a part of an app
 * whose password somebody is about to type. Only what Swarm and Compose wrote
 * themselves counts here.
 */
import type Docker from "dockerode";

const SWARM = /^com\.docker\.(swarm|stack)\./;
const COMPOSE = /^com\.docker\.compose\./;
/** Compose writes it on every container that it makes, whatever the file says. */
const STACK = "com.docker.compose.project";
type Named = Pick<Docker.ContainerInfo, "Names" | "Labels">;

/** Swarm gives such names, with the number of the task at the end. */
export const isTaskName = (name: string): boolean => /\.[a-z0-9]{25}$/.test(name);

/** Swarm gives a container the name of its task, and writes the same name on it. */
function looksLikeTask({ Names, Labels }: Named): boolean {
  const task = Labels?.["com.docker.swarm.task.name"];
  return !!task && isTaskName(task) && !!Names?.includes(`/${task}`);
}

export function trueLabels(one: Named, isTask = looksLikeTask(one)): Record<string, string> {
  const claimed = isTask ? COMPOSE : SWARM;
  return Object.fromEntries(Object.entries(one.Labels ?? {}).filter(([label]) => !claimed.test(label)));
}

/** The app that a container belongs to, by labels that are true, and which part of it this is. A single app has no parts. */
export function appOf(labels: Record<string, string>): { app: string; part: string } | null {
  const service = labels["com.docker.swarm.service.name"];
  const stack = labels["com.docker.stack.namespace"];
  if (stack && service) return { app: stack, part: service.replace(`${stack}_`, "") };
  if (service) return { app: service, part: "" };
  const project = labels["com.docker.compose.project"];
  return project ? { app: project, part: labels["com.docker.compose.service"] ?? "" } : null;
}

/** Like the one of Docker, but with labels that are true. */
export async function listContainers(docker: Docker, options?: Docker.ContainerListOptions): Promise<Docker.ContainerInfo[]> {
  const found = await docker.listContainers(options);
  // Either Compose built the image of a task, or a stack dresses up as one. Only Docker knows which.
  const unclear = found.some((one) => looksLikeTask(one) && STACK in one.Labels);
  const tasks = unclear && await docker.listContainers({ all: true, filters: { "is-task": ["true"] } });
  // The Engine sometimes serializes an empty list as null, even for running
  // containers. Keep the container in the inventory with no entries.
  const list = found.map((one) => ({
    ...one,
    Names: one.Names ?? [],
    Ports: one.Ports ?? [],
    Mounts: one.Mounts ?? [],
    Labels: trueLabels(one, looksLikeTask(one) && (!tasks || tasks.some(({ Id }) => Id === one.Id))),
  }));
  const { label = [] } = (options?.filters ?? {}) as { label?: string[] };
  return list.filter(({ Labels }) => label.every((one) => {
    const [, name, value] = /^([^=]+)(?:=(.*))?$/.exec(one) ?? [];
    return value === undefined ? name in Labels : Labels[name] === value;
  }));
}

/** A new install calls the router the first, `switchyard up` on a computer without Swarm the second. */
export const ROUTERS = ["dokploy-traefik", "switchyard-traefik"];

/** Which of them a container is, if it is one. Until 2025 the first was a service, whose container has a longer name. */
export const routerIn = ({ Names, Labels }: Named): string | undefined =>
  STACK in Labels ? undefined : ROUTERS.find((name) => name === (Labels["com.docker.swarm.service.name"] ?? Names[0]?.slice(1)));
