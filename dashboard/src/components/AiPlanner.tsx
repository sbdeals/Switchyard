import { useId, useState } from "react";
import { Cpu } from "lucide-react";
import {
  AI_CATALOG, DEFAULT_AI_PLAN, HARDWARE_OPTIONS, PRESET_KINDS, PRIVACY_TIERS, findAiPreset, recommendedModels,
  type AiPlan, type PrivacyTier,
} from "@/lib/ai-nodes/catalog";

interface Picker<T> {
  value: T;
  onChange: (value: T) => void;
  localOnly?: boolean;
}

export function PrivacySelector({ value, onChange, localOnly = false }: Picker<PrivacyTier>) {
  const group = useId();
  const current = PRIVACY_TIERS.find(tier => tier.id === value && !localOnly) ?? PRIVACY_TIERS[0];
  return (
    <fieldset className="min-w-0 space-y-2 text-xs leading-5" aria-describedby={group + "-detail"}>
      <legend className="mb-1 font-semibold">Privacy goal</legend>
      <div className="flex flex-wrap gap-2">
        {PRIVACY_TIERS.map(tier => (
          <label key={tier.id}
            className="flex grow cursor-pointer items-center gap-2 rounded-lg border border-border-control px-3 py-2 font-medium has-checked:border-brand has-checked:bg-brand-soft has-disabled:cursor-default has-disabled:opacity-60">
            <input type="radio" name={group} value={tier.id} checked={current.id === tier.id}
              disabled={localOnly && tier.id !== "local"} aria-label={tier.label} className="accent-brand"
              onChange={() => onChange(tier.id)} />
            {tier.short}
          </label>
        ))}
      </div>
      <div id={group + "-detail"} aria-live="polite" className="text-fg-muted">
        <p className="font-semibold text-fg">{current.label}</p>
        <p>{current.description} {current.note}</p>
        {localOnly && <p className="font-medium text-fg">This selection requires self-hosted AI.</p>}
      </div>
    </fieldset>
  );
}

const field = "mt-1 block w-full min-w-0 rounded-lg border border-border-control bg-bg-elevated px-2 py-2 text-sm font-normal text-fg";

export function AiPlanner({ value, onChange, modelsOnly = false, localOnly = false }: Picker<AiPlan> & { modelsOnly?: boolean }) {
  const [hardware, setHardware] = useState("");
  const tier = localOnly ? "local" : value.tier;
  const current = findAiPreset(value.presetId);
  const models = recommendedModels(hardware);
  const options = modelsOnly ? models : AI_CATALOG.filter(preset => !preset.modelId || models.includes(preset));
  const cache = findAiPreset("turboquant")!;

  function choose(presetId: string) {
    const preset = findAiPreset(presetId);
    if (preset) onChange({ tier, presetId, turboQuant: !!preset.modelId && value.turboQuant });
  }

  return (
    <div className="min-w-0 space-y-3 text-xs leading-5">
      <PrivacySelector value={tier} localOnly={localOnly}
        onChange={next => onChange({
          presetId: current?.modelId ? current.id : models[0]?.id ?? DEFAULT_AI_PLAN.presetId,
          tier: next, turboQuant: false,
        })} />
      {tier === "local" && current && (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
            <label className="min-w-0 font-medium">Your hardware
              <select className={field} value={hardware} onChange={event => {
                const next = event.target.value;
                setHardware(next);
                const matches = recommendedModels(next);
                if (next && !matches.includes(current) && matches.length) choose(matches[0].id);
              }}>
                <option value="">Show all hardware</option>
                {HARDWARE_OPTIONS.map(option => <option key={option.label}>{option.label}</option>)}
              </select>
            </label>
            <label className="min-w-0 font-medium">{modelsOnly ? "Local model" : "Model or companion tool"}
              <select className={field} value={current.id} onChange={event => choose(event.target.value)}>
                {Object.entries(PRESET_KINDS).map(([kind, label]) => {
                  const items = options.filter(option => option.kind === kind);
                  return items.length ? (
                    <optgroup key={kind} label={label}>
                      {items.map(item => <option key={item.id} value={item.id}>{item.name} · {item.hardware}</option>)}
                    </optgroup>
                  ) : null;
                })}
              </select>
            </label>
          </div>
          <div className="space-y-2 rounded-lg border border-border-strong bg-surface p-3">
            <div aria-live="polite">
              <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                <strong className="text-sm">{current.name}</strong>
                <span className="inline-flex items-center gap-1 rounded-md bg-info-soft px-2 py-0.5 font-medium text-info">
                  <Cpu aria-hidden="true" className="size-3.5" />{current.hardware}
                </span>
              </div>
              <p>{current.summary}</p>
              <p className="text-fg-muted">{current.requirements}</p>
            </div>
            {current.modelId ? (
              <>
                <label className="flex items-center gap-2 font-medium">
                  <input type="checkbox" checked={value.turboQuant} className="accent-brand"
                    onChange={event => onChange({ ...value, tier, turboQuant: event.target.checked })} />
                  Plan for {cache.name} · up to 6× smaller KV cache
                </label>
                {value.turboQuant && <p className="text-fg-muted">{cache.requirements} This plan does not change the runtime.</p>}
              </>
            ) : (
              <p className="font-medium">Set up this companion separately. Choose a chat model to create an AI connection.</p>
            )}
          </div>
          <p className="text-fg-muted">Hardware filters apply to chat models. Confirm memory, license and performance with the release you install.</p>
        </>
      )}
      {tier !== "local" && <p>Use your provider’s HTTPS address and model ID in setup. This choice does not verify or enforce privacy.</p>}
    </div>
  );
}
