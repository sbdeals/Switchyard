import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";

const docker = vi.hoisted(() => ({ running: true }));
/** An AI reads *** there: gateway/spoken.test.ts. */
const LINE = "User 'admin' initialized with randomly generated password: Sl_xsaTr4AXluaK5";
vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/api-auth", () => ({ requireAppAccess: async () => new Set(["files"]) }));
vi.mock("@/agent/lib/store", () => ({ queryLogs: async () => [{ ts: 1, text: LINE }] }));
vi.mock("@/agent/lib/docker", () => ({
  followLogs: (_app: string, _tail: number, join: (log: object) => void, kept: () => Promise<{ text: string }[]>) => {
    const show = ({ text }: { text: string }) => join({ stream: new PassThrough().end(`2026-12-26T19:00:00.000Z ${text}\n`) });
    if (docker.running) show({ text: LINE });
    else void kept().then((lines) => lines.forEach(show));
    return () => {};
  },
  readRecentLogs: async () => [{ ts: 1, text: LINE, stream: "stdout" }],
}));
import { GET as live } from "@/app/api/agent/services/logs/route";
import { GET as download } from "@/app/api/agent/services/logs/download/route";
import { redactDeploymentLog } from "./deployment-log-redaction";
import { redactDeploymentRuntimeLines } from "./deployment-runtime-redaction";

it("shows the owner the first password that an app made up, in every view of its log", async () => {
  const seen = async (get: typeof live) => {
    const reader = (await get(new Request("http://localhost/api/agent/services/logs?app=files"))).body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    for (let piece = await reader.read(); !piece.done; piece = await reader.read()) if ((text += piece.value).includes(LINE)) await reader.cancel();
    return text;
  };
  expect(await seen(live)).toContain(LINE);
  expect(await seen(download)).toContain(LINE);
  docker.running = false;
  expect(await seen(live)).toContain(LINE);
  expect(redactDeploymentRuntimeLines([{ ts: 1, text: LINE }], ["something-else"])[0].text).toBe(LINE);
  expect(redactDeploymentLog(LINE, ["something-else"])).toBe(LINE);
});
