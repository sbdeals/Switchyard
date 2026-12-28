/** Who can open an address: only this computer, the home or office, or everybody. */
import "server-only";
import { onTheInternet } from "../auto-domains";
import { reachOf, reachWords, type Reach } from "../who-opens";
import { ownContainer } from "../containers";
import { generateHostFor, HOST_ORIGIN, publicOrigin, type GeneratedHost } from "../dokploy";
import { RESERVED_PORTS } from "../port-conflicts";
import { doorsTo } from "../walls/state";
import { namesOf } from "../walls/words";
import { domainsOf, systemWorkspace } from "./workspace";

export { reachOf, reachWords, type Reach };

/** Who gets to an app past its address and its wall, through ports of this computer. Null: nobody. */
export async function openPorts(appName: string): Promise<string | null> {
  const doors = await doorsTo(appName).catch(() => []);
  const everybody = onTheInternet() ? "everybody on the internet" : "everybody in your home or office network";
  const line = (here: boolean): string[] => {
    const ports = doors.flatMap((door) => (door.here === here && door.port ? String(door.port) : []));
    return ports.length ? [`${ports.length > 1 ? `Ports ${namesOf(ports)} of this computer lead` : `Port ${ports[0]} of this computer leads`} to it, ${here ? "only for programs on this computer" : `for ${everybody}`}.`] : [];
  };
  const free = doors.some(({ port }) => port === null) ? [`It uses this computer's own network, so each port that it opens is open to ${everybody}.`] : [];
  return [...free, ...line(false), ...line(true)].join(" ") || null;
}

/** Ports of this computer that no app may have. */
export async function ownPorts(): Promise<number[]> {
  const { listens } = (await ownContainer()) ?? {};
  return listens ? [...RESERVED_PORTS, listens.port] : RESERVED_PORTS;
}

/** All addresses in use, of every project. */
export async function takenAddresses(): Promise<ReadonlySet<string>> {
  const { services } = await systemWorkspace();
  return new Set(services.flatMap(domainsOf).map(({ host }) => host));
}

/** The address a new app would get now. */
export async function addressFor(name: string): Promise<GeneratedHost & { reach: Reach }> {
  const address = await generateHostFor(name, await takenAddresses());
  return { ...address, reach: reachOf(address.host) };
}

/** What has to be done before GitHub and others can tell Dokploy about new code, if anything. */
export async function pushProblem(): Promise<string | null> {
  const reach = reachOf(new URL(await publicOrigin()).hostname);
  if (reach === "internet") return null;
  return `${reach === "computer"
    ? "No Git host can reach Dokploy, because its address only works on this computer. It needs one"
    : "Only a Git host in your own network can reach Dokploy. For GitHub and others, it needs an address"
  } on the internet first: a domain that leads to this computer. Enter it in Dokploy (${HOST_ORIGIN}) under Settings, Web Server, Server Domain.`;
}
