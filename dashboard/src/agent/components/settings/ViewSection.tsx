"use client";

import { useState, useSyncExternalStore } from "react";
import { Check, LayoutGrid, MessageCircle, PanelsTopLeft } from "lucide-react";
import { densityStore, viewPath, type StartView } from "@/lib/platform/density";
import { Section } from "./Section";

const views = [
  { id: "agent", name: "Agent", description: "Chat and apps", Icon: MessageCircle },
  { id: "simple", name: "Simple", description: "Legacy essentials", Icon: LayoutGrid },
  { id: "pro", name: "Pro", description: "Legacy controls", Icon: PanelsTopLeft },
] as const;
const store = densityStore();

export function ViewSection() {
  return (
    <Section title="Default view" line="Choose a view to open it now and remember it on this device.">
      <ViewPicker />
    </Section>
  );
}

export function ViewPicker() {
  const current = useSyncExternalStore(store.subscribe, store.readView, () => "agent");
  const [failed, setFailed] = useState(false);

  function choose(view: StartView) {
    if (!store.saveView(view)) {
      setFailed(true);
      return;
    }
    window.location.assign(viewPath(view));
  }

  return (
    <>
      <div role="group" aria-label="Default view" className="grid gap-2 sm:grid-cols-3">
        {views.map(({ id, name, description, Icon }) => (
          <button type="button" key={id} aria-label={`Use ${name}`} aria-pressed={id === current} onClick={() => choose(id)}
            className="relative flex items-center gap-3 rounded-2xl border border-[var(--color-border-strong)] px-4 py-3 text-left transition-colors hover:border-[var(--color-border-control)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand)] aria-pressed:border-[var(--color-brand)] aria-pressed:bg-[var(--color-brand)]/8 sm:flex-col sm:items-start sm:py-4">
            <Icon aria-hidden className="size-5 shrink-0" />
            <span className="grid gap-0.5">
              <span className="text-sm font-medium">{name}</span>
              <span className="text-[13px] leading-snug text-[var(--color-fg-muted)]">{description}</span>
            </span>
            {id === current && <Check aria-hidden className="absolute top-4 right-4 size-4 text-[var(--color-brand)]" />}
          </button>
        ))}
      </div>
      {failed && <p role="alert" className="text-sm">Couldn’t save your view. Allow site storage on this device and try again.</p>}
    </>
  );
}
