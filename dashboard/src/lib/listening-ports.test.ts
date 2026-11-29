import { describe, expect, it } from "vitest";
import { parseListeningPorts } from "./listening-ports";

const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n";
const row = (address: string, port: string, state = "0A") => `  0: ${address}:${port} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 0 0 1\n`;

describe("Linux listening socket tables", () => {
  it("finds silent nginx's wildcard port80 and ignores established connections", () => {
    expect(parseListeningPorts(header + row("00000000", "0050") + row("0100007F", "01BB", "01")))
      .toEqual({ listeningPorts: [80], reachablePorts: [80] });
  });

  it("includes loopback listeners for conflict detection but never suggests them", () => {
    const sockets = header + row("0100007F", "0BB8") + row("0B00007F", "0035") + row("020011AC", "1F90");
    expect(parseListeningPorts(sockets)).toEqual({ listeningPorts: [53, 3000, 8080], reachablePorts: [8080] });
  });

  it("handles IPv6 wildcard, loopback and mapped loopback addresses", () => {
    const sockets = header
      + row("00000000000000000000000000000000", "1F40")
      + row("00000000000000000000000001000000", "0BB8")
      + row("0000000000000000FFFF00000B00007F", "0035")
      + row("0000000000000000000000000100007F", "1F90");
    expect(parseListeningPorts(sockets)).toEqual({ listeningPorts: [53, 3000, 8000, 8080], reachablePorts: [8000] });
  });

  it("deduplicates IPv4/IPv6 ports and sorts numerically", () => {
    expect(parseListeningPorts(header + row("00000000", "1F90") + row("00000000", "0050")
      + row("00000000000000000000000000000000", "0050")))
      .toEqual({ listeningPorts: [80, 8080], reachablePorts: [80, 8080] });
  });

  it("accepts an empty TCP table and the IPv6 remote_address header", () => {
    expect(parseListeningPorts(header)).toEqual({ listeningPorts: [], reachablePorts: [] });
    expect(parseListeningPorts(header.replace("rem_address", "remote_address") + row("00000000", "0050")))
      .toEqual({ listeningPorts: [80], reachablePorts: [80] });
  });

  it("ignores invalid ports and malformed rows", () => {
    expect(parseListeningPorts(header + row("00000000", "0000") + row("00000000", "10000") + row("INVALID", "0050")))
      .toEqual({ listeningPorts: [], reachablePorts: [] });
  });

  it.each(["", "cat: not found", "permission denied", row("00000000", "0050")])("rejects output without a socket-table header", (output) => {
    expect(parseListeningPorts(output)).toBeNull();
  });
});
