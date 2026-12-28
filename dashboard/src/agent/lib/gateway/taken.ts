/**
 * Names in the file of a stack that lead to something else already. With two of
 * one name in a network, Docker sends every second question to the wrong one:
 * an app would tell the password of its database to whoever answers.
 */
import "server-only";
import { isTaskName } from "../labels";
import { SHARED_NETWORK, isWall } from "../walls/names";
import { fieldsOf, isOpen, listOf, namesIn, outsideName, read } from "./reach";

/** What runs here already. `part`: its name in the file of its stack. */
export interface Known { appName: string; part: string | null; networks: readonly string[] }

const plain = (name: string): string => name.toLowerCase().replace(/^tasks\./, "");
/** The programs behind Switchyard, and names that nobody but Docker gives out. */
const isOurs = (name: string): boolean => /^(dokploy|switchyard)([-.]|$)/.test(plain(name)) || isTaskName(name);
const isShared = ({ networks }: Known): boolean => networks.includes(SHARED_NETWORK);

/** `page`: the part that gets an address, and with it a place in the network that all projects without a wall share. */
export function takenIn(text: string, known: readonly Known[], page?: string): string[] {
  const file = read(text);
  const networks = fieldsOf(file.networks);
  const found: string[] = [];
  const parts = Object.entries(fieldsOf(file.services)).map(([name, value]) => {
    const spec = fieldsOf(value);
    const aliases = Object.values(fieldsOf(spec.networks)).flatMap((options) => listOf(fieldsOf(options).aliases));
    const names = [name, spec.container_name, spec.hostname, ...aliases].filter((one) => one !== undefined && one !== null).map(String);
    const on = spec.networks ? namesIn(spec.networks) : ["default"];
    const shared = name === page || on.some((key) => isOpen(key) || key === SHARED_NETWORK || outsideName(key, networks[key]) === SHARED_NETWORK);
    const borrowed = [spec.network_mode, spec.pid, spec.ipc, ...listOf(spec.volumes_from)].map(String).filter((from) => from.startsWith("container:")).map((from) => from.split(":")[1]);
    found.push(...borrowed.filter(isOurs));
    return { name, names, shared };
  });

  const isTaken = (name: string) => isOurs(name) || known.some(({ appName, part, networks: on }) => (part === null
    ? plain(name) === plain(appName) && on.some((network) => network === SHARED_NETWORK || isWall(network))
    : ["-", "_"].some((sign) => plain(name).replace(/-\d+$/, "") === plain(`${appName}${sign}${part}`))));
  // Two stacks in the shared network: the page of one looks for its "db", and the "db" of the other answers.
  const stacks = known.flatMap((one) => (one.part === null ? [] : [{ ...one, part: one.part }]));
  const others = new Set(stacks.filter((one) => stacks.some((beside) => beside.appName === one.appName && beside.part !== one.part && isShared(beside))).map(({ part }) => plain(part)));
  const answering = new Set(stacks.filter(isShared).map(({ part }) => plain(part)));
  for (const { name, names, shared } of parts) {
    found.push(...names.filter((one) => isTaken(one) || (shared && others.has(plain(one)))));
    if (answering.has(plain(name)) && parts.some((beside) => beside.name !== name && beside.shared)) found.push(name);
  }
  found.push(...Object.entries(fieldsOf(file.volumes)).flatMap(([key, value]) => outsideName(key, value) ?? []).filter(isOurs));
  return [...new Set(found)];
}
