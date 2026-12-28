/** For tests: what Docker says about a container that Swarm made. Without the name on it, nobody believes the rest. */
export const taskOf = (service: string, more: Record<string, string> = {}, task = `${service}.1.0123456789abcdefghijklmno`) => ({
  Names: [`/${task}`], Labels: { "com.docker.swarm.service.name": service, "com.docker.swarm.task.name": task, ...more } as Record<string, string>,
});
