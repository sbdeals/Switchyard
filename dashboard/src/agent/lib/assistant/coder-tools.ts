/** How the assistant hands a bigger programming job to Claude Code or Codex. */
import "server-only";
import { stopJob } from "../core/jobs";
import { getSettings } from "../core/settings";
import { quoted } from "../gateway/redact";
import { tool } from "../gateway/registry";
import type { Tool, ToolResult } from "../gateway/types";
import { CODERS } from "./coder-list";
import { WORKSPACE } from "./home";
import { jobFolder, lastCoder, letWork, readyCoders, thinksWith, type Report } from "./coders";
import type { CoderId } from "./types";
import { lasting } from "./words";

/** After that the owner can go on talking, and hears later what came of it. */
const HERE_MS = 75_000;
const MOST_SAID = 5_000;

function resultOf(id: CoderId, folder: string, { state, said, problem, files, ms }: Report): ToolResult {
  const { name } = CODERS[id];
  const wrote = files.length ? `It wrote or changed: ${files.join(", ")}.` : "It changed no file.";
  const report = said && quoted(name, said.length > MOST_SAID ? `${said.slice(0, MOST_SAID)}…` : said);
  if (state === "failed") {
    return { ok: false, summary: `${name} couldn't finish “${folder}”`, text: [`NOT DONE. ${problem}`, wrote, report].filter(Boolean).join("\n") };
  }
  if (state === "stopped") {
    return { ok: false, summary: `${name} was stopped at “${folder}”`, text: `STOPPED. Somebody stopped ${name}. ${wrote} Don't start it again unless the owner asks for it.` };
  }
  return {
    ok: true, summary: `${name} worked on “${folder}” for ${lasting(ms)}`,
    text: [
      `FINISHED, BUT NOT CHECKED YET. ${name} worked for ${lasting(ms)}. ${wrote}`, report,
      `Check it before you say that it works: look into ${WORKSPACE}/${folder} and try it, if you have a terminal. If something is missing, give it the rest with give_to_coder and the same folder. If the owner wants it online, use publish_folder.`,
    ].filter(Boolean).join("\n"),
  };
}

export async function coderTools(): Promise<Tool[]> {
  const ready = await readyCoders();
  if (!ready.length) return [];
  const names = ready.map((id) => CODERS[id].name);
  const chosen = ({ who, folder }: { who?: string; folder: string }): CoderId => {
    const before = lastCoder(folder.trim());
    return ready.find((id) => CODERS[id].name === who) ?? ready.find((id) => id === before) ?? ready[0];
  };
  return [tool<{ folder: string; job: string; who?: string }>({
    name: "give_to_coder", title: "Hand a bigger programming job to Claude Code or Codex", risk: "danger", only: "assistant",
    description: `Hands a whole programming job to ${names.join(" or ")}, a programmer who works in a folder of your own computer and takes minutes. For everything bigger than one page. The same folder again: it remembers what it did there.`,
    input: {
      type: "object", required: ["folder", "job"],
      properties: {
        folder: { type: "string", description: `Short name of its folder in ${WORKSPACE}, like recipes`, maxLength: 80 },
        job: { type: "string", description: "Everything it has to know: what to build, for whom, how it should look, when it is good. It can't see this conversation", maxLength: 20_000 },
        ...(ready.length > 1 ? { who: { type: "string", enum: names, description: "Leave it out if the owner has no wish" } } : {}),
      },
    },
    doing: (input) => `Handing “${input.folder}” to ${CODERS[chosen(input)].name}`,
    async plan(input) {
      const id = chosen(input);
      const folder = jobFolder(input.folder);
      const { name, internet } = getSettings("assistant");
      const online = internet && !getSettings("brain").private;
      const { line, responsesPath } = await thinksWith(id);
      const lines = [
        `It works in ${name}'s own computer, in the work folder. If ${name} put copies of your files there, it can read them.`,
        "For this job it can run commands and change files there without further prompts. Your client settings stay unchanged.",
        online ? "Your internet setting allows web access through Switchyard. Your home network stays closed."
          : "General internet access is off. The helper can still reach its model.",
        `It can't open your apps, your folders, or what ${name} knows and remembers.`,
        line, `The job: ${input.job}`,
      ];
      return {
        // It runs what it finds in that folder, with the owner's sign-in at hand. So the assistant can't send it there by itself.
        title: `Let ${CODERS[id].name} work on “${folder}”`, risk: "danger", verb: "Let it work",
        lines,
        // Different servers can advertise the same model name. The private
        // stamp adds the route fingerprint without exposing the server URL.
        ...(responsesPath ? { stamp: JSON.stringify([lines, responsesPath]) } : {}),
      };
    },
    async run(input, { actor, signal, note, later }) {
      const id = chosen(input);
      const folder = jobFolder(input.folder);
      const { job, report } = await letWork({ id, folder, job: input.job, conversationId: actor.conversationId });
      note(`${CODERS[id].name} is at work`);
      const stop = () => { stopJob(job.id); };
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      let timer: NodeJS.Timeout | undefined;
      const first = await Promise.race([report, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), HERE_MS); })]);
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (first) return resultOf(id, folder, first);
      later(report.then((late) => resultOf(id, folder, late)));
      return {
        ok: true, summary: `Handed “${folder}” to ${CODERS[id].name}`,
        text: `STILL WORKING. ${CODERS[id].name} goes on with this by itself, and you are told right here when it has finished. Tell the owner that in one sentence. Don't wait for it, and don't call this again for the same job.`,
      };
    },
  })];
}
