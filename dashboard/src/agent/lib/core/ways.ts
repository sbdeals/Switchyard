/**
 * On which way a request came to Switchyard.
 *
 * Browsers send a cookie to every port of a host. So an app that opens a port
 * of its own gets the cookie of whoever visits it at the address where they
 * also open Switchyard, and could come with it itself. It gives itself away
 * by its way: apps come from Docker's own networks.
 */
import "server-only";
import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { openSession, SESSION_COOKIE } from "../session";
import { makeWord, WAY_HEADER, wayIn, written } from "./way-header";

export type Way =
  /** From another container: an app, or a router or a tunnel in front of Switchyard. */
  | "inside"
  /** From this computer. Docker shows a browser on it, and every container that goes by a port of it, as the same address. */
  | "here"
  /** From this computer as well, but by its address for the others. The only apps that can do this are those that use the computer's own network. */
  | "around"
  | "outside";

/** Apps come on the first ones. */
const LEVEL: Record<Way, number> = { inside: 0, here: 1, around: 2, outside: 3 };

/** Whether a sign-in that was given on one way is good on another. Older ones, and those of the desktop app and the command line, say nothing. */
export const isGoodOn = (given: Way | undefined, way: Way | undefined): boolean => given === undefined || LEVEL[way ?? "inside"] >= LEVEL[given];

/** Docker keeps the first address of each network for this computer. */
const firstIn = (address: string, netmask: string): string => {
  const mask = netmask.split(".").map(Number);
  return address.split(".").map((part, at) => (Number(part) & mask[at]) + (at === 3 ? 1 : 0)).join(".");
};

export function wayOf(peer: string | undefined, own = networkInterfaces()): Way {
  const address = peer?.replace(/^::ffff:(?=\d+\.)/i, "") ?? "";
  const kind = isIP(address);
  if (!kind) return "inside";
  const all = Object.values(own).flatMap((addresses) => addresses ?? []);
  if (address === "::1" || address.startsWith("127.")) return "here";
  if (all.some((mine) => mine.address === address || (mine.family === "IPv4" && firstIn(mine.address, mine.netmask) === address))) return "here";
  if (address === process.env.SWITCHYARD_HOST_IP?.trim()) return "around";
  const near = new BlockList();
  for (const { address: mine, cidr, family } of all) if (cidr) near.addSubnet(mine, Number(cidr.split("/")[1]), family === "IPv6" ? "ipv6" : "ipv4");
  return near.check(address, kind === 6 ? "ipv6" : "ipv4") ? "inside" : "outside";
}

/**
 * Whether a cookie may stay. Only a sign-in says on which way it was given, and
 * only in the letters in which Switchyard writes it: a program can write it
 * differently, and what reads it later would still understand it.
 */
function isGood(cookie: string, way: Way): boolean {
  const at = cookie.indexOf("=");
  if (cookie.slice(0, at).trim() !== SESSION_COOKIE) return true;
  const token = cookie.slice(at + 1);
  return /^[\w-]*$/.test(token) && isGoodOn(openSession(token)?.via, way);
}

function look(request: IncomingMessage, socket: Socket): void {
  const { headers } = request;
  // After a form, Next asks itself for the page that comes next, and passes on the headers of whoever sent the form.
  const way = wayIn({ get: (name) => headers[name] as string }) ?? wayOf(socket.remoteAddress);
  headers[WAY_HEADER] = written(way);
  const cookies = headers.cookie?.split(";");
  // Filtering out only a bad duplicate would turn an ambiguous request into
  // an authenticated one. Keep all session cookies out in that case.
  const session = (part: string) => part.split("=", 1)[0].trim() === SESSION_COOKIE;
  const ambiguous = (cookies?.filter(session).length ?? 0) > 1;
  const kept = cookies?.filter((part) => ambiguous ? !session(part) : isGood(part, way)).join(";").trim();
  if (kept) headers.cookie = kept; else delete headers.cookie;
}

/**
 * From now on every request says on which way it came, and a sign-in that isn't
 * good there is gone from it before anything of Switchyard sees it.
 */
export function watchWays(): void {
  if (!makeWord()) return;
  subscribe("http.server.request.start", (message) => {
    const { request, socket } = message as { request: IncomingMessage; socket: Socket };
    look(request, socket);
  });
  // Next takes requests while it starts, and answers them now. Those that wait behind another one can't be found: src/proxy.ts turns them away.
  type Handle = Socket & { _httpMessage?: { req?: IncomingMessage } };
  for (const socket of (process as unknown as { _getActiveHandles(): Handle[] })._getActiveHandles()) {
    if (socket._httpMessage?.req?.method) look(socket._httpMessage.req, socket);
  }
}
