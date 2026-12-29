"use client";

import { DEFAULT_OPTIONS, EFFORTS, WITH_BUDGET, type ModelOptions } from "@/agent/lib/models/options";
import type { BrainInfo } from "@/agent/lib/models/types";
import { button, field, Problem } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";

interface Props {
  active: NonNullable<BrainInfo["active"]>;
  busy: boolean;
  problem: string;
  save: (options: ModelOptions & { key: string }) => Promise<boolean>;
}

const effort = { auto: "Automatic", none: "Off", low: "Low", medium: "Medium", high: "High" };

export function ModelSettings({ active, busy, problem, save }: Props) {
  const { options, key, label, local, speaks, model, maxOutput } = active;
  const levels = speaks === "anthropic" ? EFFORTS.filter((one) => one !== "none" && (one === "auto" || !WITH_BUDGET.test(model))) : EFFORTS;
  const summary = [
    `${options.turns} ${options.turns === 1 ? "step" : "steps"}`, options.tools === "full" ? "Full tools" : "Basic tools",
    `Reasoning ${effort[options.reasoning].toLowerCase()}`, local && `App hints ${options.hints ? "on" : "off"}`,
    options.output && `${options.output} output tokens`,
  ].filter(Boolean).join(" · ");
  return (
    <details className="min-w-0 rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3.5 sm:px-5">
      <summary className="cursor-pointer text-sm font-medium">
        Model settings <span className="ml-1 text-[13px] font-normal text-[var(--color-fg-muted)]">{summary}</span>
      </summary>
      <form key={JSON.stringify(options)} className="mt-4 grid gap-3 text-[13px]" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void save({
          key, turns: Number(data.get("turns")), tools: data.get("tools") as ModelOptions["tools"],
          reasoning: data.get("reasoning") as ModelOptions["reasoning"], hints: data.has("hints"),
          output: data.get("output") ? Number(data.get("output")) : null,
        });
      }}>
        <p className="break-words">Applies to new conversations with {label}. Your approval rules still apply.</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="min-w-0">Max steps per request
            <input className={cn(field, "mt-1")} type="number" min="1" required name="turns" defaultValue={options.turns} />
          </label>
          <label className="min-w-0">Tools
            <select className={cn(field, "mt-1")} name="tools" defaultValue={options.tools}>
              <option value="full">Full</option><option value="basic">Basic</option>
            </select>
          </label>
          <label className="min-w-0">Reasoning
            <select className={cn(field, "mt-1")} name="reasoning" defaultValue={options.reasoning}>
              {levels.map((one) => <option key={one} value={one}>{effort[one]}</option>)}
            </select>
          </label>
          {speaks !== "codex" && <label className="min-w-0">Max output tokens
            <input className={cn(field, "mt-1")} type="number" min="1" max={maxOutput ?? undefined} name="output" placeholder="Model default" defaultValue={options.output ?? ""} />
          </label>}
        </div>
        <p className="leading-relaxed text-[var(--color-fg-muted)]">
          Full includes the sandbox terminal, files, helpers and web access when allowed. Basic offers a shorter list of Switchyard tools and treats simple questions as read-only.
          {local && " Automatic leaves reasoning to the model. Some engines reject explicit levels."}
        </p>
        {local && <label className="flex items-start gap-2 leading-relaxed">
          <input type="checkbox" className="mt-1 shrink-0" name="hints" defaultChecked={options.hints} />
          <span>Add app hints <span className="text-[var(--color-fg-muted)]">Prefixes text prompts with matching app names and tool suggestions. Uses a standard reply after a declined or expired approval.</span></span>
        </label>}
        {active.instructions && (
          <details className="min-w-0">
            <summary className="cursor-pointer font-medium">Preview Switchyard instructions</summary>
            <p className="mt-2 text-[var(--color-fg-muted)]">Current assistant and screen instructions. Saved notes, credentials and per-message hints are excluded.</p>
            <pre tabIndex={0} className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg bg-[var(--color-bg)] p-3 font-sans leading-relaxed [overflow-wrap:anywhere]">{active.instructions}</pre>
          </details>
        )}
        <Problem text={problem} />
        <div className="flex flex-wrap gap-2">
          <button className={button.strong} type="submit" disabled={busy}>Save model settings</button>
          <button className={button.plain} type="button" disabled={busy} onClick={(event) => {
            event.currentTarget.form?.reset();
            void save({ key, ...DEFAULT_OPTIONS });
          }}>Restore defaults</button>
        </div>
      </form>
    </details>
  );
}
