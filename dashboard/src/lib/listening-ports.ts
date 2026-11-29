export interface ListeningPorts {
  /** Every TCP listener, including loopback-only listeners. */
  listeningPorts: number[];
  /** Listeners bound outside loopback and potentially reachable by Traefik. */
  reachablePorts: number[];
}

/** Parse Linux socket tables without retaining addresses, process IDs or logs. */
export function parseListeningPorts(tables: string): ListeningPorts | null {
  if (!/^\s*sl\s+local_address\s+(?:rem|remote)_address\s+st\b/m.test(tables)) return null;
  const listening = new Set<number>();
  const reachable = new Set<number>();
  for (const line of tables.split(/\r?\n/)) {
    const match = line.match(/^\s*\d+:\s+([\dA-F]{8}|[\dA-F]{32}):([\dA-F]{4})\s+[\dA-F]+:[\dA-F]{4}\s+0A\s/i);
    if (!match) continue;
    const address = match[1].toUpperCase();
    const port = Number.parseInt(match[2], 16);
    if (port < 1 || port > 65535) continue;
    listening.add(port);
    // procfs stores each address word in host byte order on Docker's supported
    // little-endian hosts. Include all of 127/8, notably Docker DNS 127.0.0.11.
    const ipv4Loopback = address.length === 8 && address.endsWith("7F");
    const ipv6Loopback = address === "00000000000000000000000001000000";
    const mappedLoopback = /^(?:0000000000000000FFFF0000|000000000000000000000000)[\dA-F]{6}7F$/.test(address);
    if (!ipv4Loopback && !ipv6Loopback && !mappedLoopback) reachable.add(port);
  }
  const sorted = (ports: Set<number>) => [...ports].sort((a, b) => a - b);
  return { listeningPorts: sorted(listening), reachablePorts: sorted(reachable) };
}
