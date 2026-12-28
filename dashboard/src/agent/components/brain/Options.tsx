"use client";

import { useState } from "react";
import type { BrainInfo, BrainOption, ModelOption } from "@/agent/lib/models/types";
import { api } from "@/agent/components/shell/api";
import { button, field, Problem } from "@/agent/components/shell/panel-ui";
import { cn } from "@/agent/lib/utils";
import { ModelRow, Spinner } from "./parts";
import type { Acting } from "./use-brain";
import { cents } from "./words";

/** So many can be looked over. The others are searched for. */
const AT_ONCE = 8;

/** The models of one of the ways outside. `look`: only to see what there is and what it costs. */
export function Options({ way, brain, acting: { busy, act, failed }, look, onUse }: {
  way: BrainOption; brain: BrainInfo; acting: Acting; look?: boolean; onUse?: (model: string) => Promise<unknown>;
}) {
  const [wanted, setWanted] = useState("");
  const words = wanted.toLowerCase().split(/\s+/).filter(Boolean);
  const all = way.models.filter(({ id, name }) => words.every((word) => `${name} ${id}`.toLowerCase().includes(word)));
  const now = way.models.find(({ id }) => id === way.model);
  // The chosen one stands first, so that nobody has to look for it.
  const shown = [...all].sort((a, b) => Number(b === now) - Number(a === now)).slice(0, AT_ONCE);
  const used = ({ id }: ModelOption) => brain.active?.id === way.id && way.model === id;
  const use = (id: string) => act(`${way.id} ${id}`, () => onUse?.(id) ?? api("/api/agent/brain", { method: "PATCH", body: { use: { id: way.id, model: id } } }));
  return (
    <div className="grid gap-2">
      {way.models.length > AT_ONCE && <input type="search" value={wanted} onChange={(event) => setWanted(event.target.value)} aria-label={`Find a model of ${way.name}`} placeholder={`Find one of ${way.models.length} models`} className={cn(field, "max-w-sm")} />}
      {shown.length > 0 && (
        <ul className="grid gap-2" aria-label={`Models of ${way.name}`}>
          {shown.map((option) => (
            <ModelRow
              key={option.id} option={option} used={used(option)} note={option.why}
              side={option.perQuestion ? `${cents(option.perQuestion)} a question` : null}
              action={!look && (
                <button type="button" disabled={busy !== "" || brain.private || option.fits === "no"} onClick={() => void use(option.id)} className={option === now || (!now && option.recommended) ? button.strong : button.plain}>
                  {busy === `${way.id} ${option.id}` ? <Spinner>Trying it out</Spinner> : "Use it"}
                </button>
              )}
            >
              <Problem text={failed(`${way.id} ${option.id}`)} />
            </ModelRow>
          ))}
        </ul>
      )}
      {!all.length && wanted && <p className="px-1 text-[13.5px] text-[var(--color-fg-muted)]">There is no model with that name.</p>}
      {all.length > shown.length && <p className="px-1 text-[13px] text-[var(--color-fg-subtle)]">And {all.length - shown.length} more. Search for the one you want.</p>}
    </div>
  );
}
