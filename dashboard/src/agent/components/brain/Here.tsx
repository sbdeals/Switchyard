"use client";

import { useState } from "react";
import { ChevronDown, Trash2 } from "lucide-react";
import type { Job } from "@/agent/lib/core/types";
import { downloadSize } from "@/agent/lib/models/catalog";
import type { BrainInfo, ModelOption } from "@/agent/lib/models/types";
import { api } from "@/agent/components/shell/api";
import { JobLine } from "@/agent/components/shell/jobs";
import { button, Problem, Sure } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";
import { Know, ModelRow, Outside, Spinner } from "./parts";
import type { Acting } from "./use-brain";
import { canAnswer, wordsASecond } from "./words";

const PATH = "/api/agent/brain/models";
const RUNS: Record<string, string> = {
  own: "Switchyard does, in a closed box without a way to the internet. Only the download comes from outside, from Ollama.",
  ollama: "Ollama does, the program that you have installed. Switchyard gets the models there and asks them.",
  lmstudio: "LM Studio does, the program that you have installed. If you have linked it with another computer of yours, that one may do the thinking.",
  docker: "Docker does, with its Model Runner. Switchyard gets the models there and asks them.",
};

/** Models that run on this computer: what is here, what would fit, and getting one. */
export function Here({ brain: { state, engine, active, ways }, jobs, acting }: { brain: BrainInfo; jobs: Job[]; acting: Acting }) {
  const [more, setMore] = useState(false);
  const [told, setTold] = useState(false);
  const way = ways.find(({ kind }) => kind === "local")!;
  const disconnect = () => acting.act("disconnect", () => api(PATH, { method: "DELETE", body: { id: way.model, engine: way.engine, action: "disconnect" } }));
  // Which one is best changes with the free memory. The order stays, so that no button moves away under somebody's finger.
  const [order] = useState(() => way.models.map(({ id }) => id));
  const place = ({ id }: ModelOption) => (order.includes(id) ? order.indexOf(id) : order.length);
  const models = [...way.models].sort((a, b) => place(a) - place(b));
  // What is here, or on its way, stays in sight, even if there is no room for it at the moment.
  const first = models.filter(({ id, fits, installed, pieces }) => fits !== "no" || installed || pieces !== undefined || jobs.some(({ subject }) => subject === id));
  const rest = models.filter((one) => !first.includes(one));
  const rows = (options: ModelOption[]) => (
    <ul className="grid gap-2">
      {options.map((option) => <Row key={`${engine.kind}:${option.id}`} {...{ option, engine, acting }} used={Boolean(active?.local && option.installed) && way.engine === engine.kind && way.model === option.id} active={canAnswer(state.stage) ? active : null} job={jobs.find(({ subject }) => subject === option.id)} />)}
    </ul>
  );
  return (
    <div className="grid gap-x-10 gap-y-7 @3xl:grid-cols-[minmax(0,1fr)_17rem]">
      <div className="grid min-w-0 content-start gap-3">
        {way.engine && way.model && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <button type="button" disabled={acting.busy !== "" || jobs.some(({ state }) => state === "running")} onClick={() => void disconnect()} className={button.plain}>Disconnect from Switchyard</button>
            <p className="min-w-0 flex-1 basis-48 break-words text-[13px] text-[var(--color-fg-muted)]">{way.model} stays installed {way.engine === "ollama" ? "in Ollama" : "on this computer"}.</p>
            <Problem text={acting.failed("disconnect")} />
          </div>
        )}
        {engine.needsProgram && <GetProgram />}
        {!engine.needsProgram && !way.models.length && <p className="text-[14px] leading-relaxed text-[var(--color-fg-muted)]">There is no model in {engine.name} yet. Get one there, and it shows up here by itself.</p>}
        {first.length > 0 ? rows(first) : rest.length > 0 && (
          <p className="text-[14px] leading-relaxed text-[var(--color-fg-muted)]">No model fits right now. Switch off an app that you don’t need, or choose one of the other ways.</p>
        )}
        {rest.length > 0 && (
          <div>
            <button type="button" aria-expanded={more} onClick={() => setMore(!more)} className={cn(button.quiet, "-ml-2.5")}>
              <ChevronDown className={cn("size-3.5 transition-transform", more && "rotate-180")} aria-hidden="true" /> {!first.length ? "Show them all" : rest.length === 1 ? "A bigger one doesn’t fit" : `${rest.length} bigger ones don’t fit`}
            </button>
            {more && <div className="mt-2">{rows(rest)}</div>}
          </div>
        )}
        {engine.kind !== null && !engine.gets && way.models.length > 0 && <p className="text-[13px] text-[var(--color-fg-subtle)]">You get more models in {engine.name} itself. They show up here.</p>}
      </div>
      <div>
        <button type="button" aria-expanded={told} onClick={() => setTold(!told)} className={cn(button.quiet, "-ml-2.5 -mt-3 @3xl:hidden")}>
          <ChevronDown className={cn("size-3.5 transition-transform", told && "rotate-180")} aria-hidden="true" /> What to expect, and who runs it
        </button>
        {/* In a narrow column the other ways would be pushed far down by this. */}
        <div className={cn("content-start gap-5 @3xl:grid", told ? "mt-3 grid @3xl:mt-0" : "hidden")}>
          <Know title="Your computer">{engine.computer}</Know>
          <Know title="What to expect">
            Local models get the same tools as connected models. Response time depends on the model and your computer.
            {engine.card === false && " This computer will use its processor for inference."}
          </Know>
          {engine.kind && <Know title="Who runs it">{RUNS[engine.kind]}</Know>}
        </div>
      </div>
    </div>
  );
}

function Row({ option, used, active, job, engine, acting: { busy, act, failed } }: {
  option: ModelOption; used: boolean; active: BrainInfo["active"]; job: Job | undefined; engine: BrainInfo["engine"]; acting: Acting;
}) {
  const [sure, setSure] = useState(false);
  const { id, name, installed, pieces, fits, sizeBytes, licence, why } = option;
  const running = job?.state === "running";
  const take = () => act(id, () => api(PATH, { body: { id } }));
  const drop = async (action: "discard" | "delete") => { await act(`drop ${id}`, () => api(PATH, { method: "DELETE", body: { id, engine: engine.kind, action } })); setSure(false); };
  const ollama = engine.kind === "ollama";
  const deletion = ollama ? `Delete the original ${id} from Ollama on this computer? Other apps that use it will lose access.` : `Delete ${name} from this computer?`;
  const speed = used ? wordsASecond(option.writes) : null;
  const notes = [used ? speed && `Tried here with one of Switchyard’s tools. It writes ${speed}.` : why, !installed && licence && `Its license: ${licence[0].toLowerCase()}${licence.slice(1)}`].filter(Boolean).join(" ");
  const look = option.recommended || pieces !== undefined ? button.strong : button.plain;
  return (
    <ModelRow
      option={option} used={used && !running} note={notes}
      side={pieces === undefined || running ? sizeBytes && downloadSize(sizeBytes) : pieces ? `${downloadSize(pieces)} of ${downloadSize(sizeBytes!)} are here` : "Some of it is here"}
      action={!running && !engine.needsProgram && (fits !== "no" || installed) && (
        <span className="flex items-center gap-1">
          {!installed && pieces !== undefined && <button type="button" disabled={busy !== ""} onClick={() => void drop("discard")} className={button.quiet}>Discard download</button>}
          <button type="button" disabled={busy !== "" || fits === "no"} onClick={() => void take()} className={installed ? button.plain : look}>
            {busy === id ? <Spinner>One moment</Spinner> : installed ? "Use it" : pieces !== undefined ? "Go on" : "Get it"}
          </button>
        </span>
      )}
    >
      {running && <JobLine job={job} />}
      {/* Two of them don't fit into the memory together, so the one from before sleeps while this one is tried out. */}
      {running && <p className="text-[13px] text-[var(--color-fg-subtle)]">{!active ? "You can leave this page. It goes on." : active.local && installed ? "Your questions wait until it is ready." : `${active.label} goes on answering until then.`}</p>}
      {job?.state === "failed" && <Problem text={job.error ?? ""} />}
      <Problem text={failed(id) || failed(`drop ${id}`)} />
      {installed && engine.gets && !running && (sure
        ? <Sure question={used ? `${deletion} Your assistant will need another model to answer.` : deletion} yes={ollama ? "Delete original model" : "Delete model"} busy={busy !== ""} onYes={() => void drop("delete")} onNo={() => setSure(false)} />
        : <div><button type="button" disabled={busy !== ""} onClick={() => setSure(true)} className={cn(button.quiet, "-ml-2.5 !py-1")}><Trash2 className="size-3.5" aria-hidden="true" /> {ollama ? "Delete from Ollama" : "Delete from this computer"}</button></div>)}
    </ModelRow>
  );
}

/** On a Mac or a Windows computer without a program that can run a model: one button, one sentence, and it notices by itself. */
function GetProgram() {
  return (
    <section className="rounded-2xl border border-[var(--color-ask-border)] bg-[var(--color-ask-bg)] p-4 sm:p-5">
      <h3 className="display text-xl">One free program is missing</h3>
      <p className="mt-1.5 max-w-lg text-[14px] leading-relaxed text-[var(--color-ask-fg)]">It is called Ollama, and it runs the models. Get it, install it, and open it once.</p>
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Outside strong href="https://ollama.com/download">Get the free engine</Outside>
        <p role="status" className="inline-flex items-center gap-2 text-[13.5px] text-[var(--color-ask-fg)]"><Spinner>Looking for it. This page goes on by itself.</Spinner></p>
      </div>
      <p className="mt-4 text-[13px] leading-relaxed text-[var(--color-ask-fg)]">You have LM Studio already? That works as well: open it, and switch its server on under Developer.</p>
    </section>
  );
}
