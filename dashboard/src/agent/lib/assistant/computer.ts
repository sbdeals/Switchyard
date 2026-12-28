/** The assistant's own computer, seen from outside. */
import "server-only";
import { boxState, boxUse, runInBox } from "../containers";
import { getSettings } from "../core/settings";
import type { Shell } from "../core/terminals";
import { changeAssistant } from "./change";
import { listVisits, openHosts } from "./door";
import { terminalLines } from "./engine";
import { HELPER } from "./helper-home";
import { ASSISTANT, ASSISTANT_USER, HELPER_HOME, WORKSPACE } from "./home";
import { restartAssistant } from "./runtime";
import type { ComputerInfo } from "./types";

/** Where its own terminal is at home, too: the owner and the assistant see the same settings and sign-ins. */
const TOOL_HOME = "/opt/data/home";
/** Its newest files, without what programs put there for themselves. */
const NEWEST_FILES = `cd ${WORKSPACE} 2>/dev/null && find . \\( -name node_modules -o -name '.?*' -o -name __pycache__ \\) -prune -o -type f -printf '%T@\\t%s\\t%P\\n' | sort -rn | head -12`;
const DISK_FOR_MS = 60_000;

const g = globalThis as unknown as { __switchyardBoxDisk?: { at: number; bytes: number | null } };

async function inside(script: string, user = String(ASSISTANT_USER)): Promise<string> {
  const { out } = await runInBox(ASSISTANT, ["sh", "-c", script], { user, signal: AbortSignal.timeout(10_000) });
  return out;
}

async function disk(): Promise<number | null> {
  const known = g.__switchyardBoxDisk;
  if (known && Date.now() - known.at < DISK_FOR_MS) return known.bytes;
  // Neither of the two can look into the other one's home.
  const sizes = await Promise.all([inside("du -sk /opt/data 2>/dev/null"), inside(`du -sk ${HELPER_HOME} 2>/dev/null`, HELPER)].map((size) => size.catch(() => "")));
  const bytes = sizes.reduce((sum, size) => sum + (Number.parseInt(size, 10) || 0), 0) * 1024 || null;
  g.__switchyardBoxDisk = { at: Date.now(), bytes };
  return bytes;
}

async function files(): Promise<ComputerInfo["files"]> {
  const lines = (await inside(NEWEST_FILES).catch(() => "")).split("\n").filter(Boolean);
  return lines.map((line) => {
    const [changed, bytes, ...path] = line.split("\t");
    return { path: path.join("\t"), bytes: Number(bytes), changedAt: Math.round(Number(changed) * 1000) };
  });
}

/** For the owner, to look around in there and to type. */
export const computerShell = (): Shell => ({
  container: ASSISTANT, command: ["sh", "-c", "umask 002; exec bash -l"], user: String(ASSISTANT_USER), folder: WORKSPACE, env: { HOME: TOOL_HOME },
});

export async function computerInfo(): Promise<ComputerInfo> {
  const { internet } = getSettings("assistant");
  const state = await boxState(ASSISTANT).catch(() => null);
  const running = state?.running ?? false;
  const nothing = { memory: null, cpu: null };
  const [use, size, newest] = running ? await Promise.all([boxUse(ASSISTANT).catch(() => nothing), disk(), files()]) : [nothing, null, []];
  return { running, since: running ? state!.startedAt : null, ...use, disk: size, internet, hosts: openHosts(), files: newest, visits: listVisits(), terminal: terminalLines() };
}

export async function changeComputer({ internet, restart }: Record<string, unknown>): Promise<ComputerInfo> {
  if (internet !== undefined) await changeAssistant({ internet });
  if (restart === true) await restartAssistant();
  return computerInfo();
}
