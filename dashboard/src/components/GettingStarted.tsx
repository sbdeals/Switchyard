"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowRight, CheckCircle2, Circle, Laptop, PanelsTopLeft, Workflow, X } from "lucide-react";
import type { ProjectNode, Service } from "@/lib/dokploy";
import { DEFAULT_AI_PLAN, findAiPreset, PRIVACY_TIERS, type AiPlan } from "@/lib/ai-nodes/catalog";
import {
  dismissOnboarding,
  getOnboardingChecklist,
  isOnboardingDismissed,
  onboardingDestination,
  type OnboardingGoal,
  type OnboardingItem,
} from "@/lib/onboarding";
import { AiPlanner } from "./AiPlanner";

const goals = [
  { id: "app", icon: PanelsTopLeft, title: "Launch an app", hint: "Start with a ready-made app template." },
  { id: "ai", icon: Laptop, title: "Run private AI", hint: "Find a model that fits your computer." },
  { id: "workflow", icon: Workflow, title: "Automate a workflow", hint: "Turn a routine task into repeatable steps." },
] as const;

const steps = ["Pick a goal", "Connect or run Local AI", "Launch"];

const destinations = {
  project: { label: "Create a project", detail: "Give your work a home first. Return here after you create a project." },
  environment: { label: "Add an environment", detail: "Choose where your app or AI will run. Add an environment in Projects, then return here." },
  access: { label: "AI setup unavailable", detail: "Check your connection or ask a workspace administrator for permission to add AI." },
  app: { label: "Browse app templates", detail: "Choose a template and review its settings before you deploy." },
  ai: { label: "Open AI setup", detail: "Enter your model’s connection details and review them before saving." },
  workflow: { label: "Open workflow editor", detail: "Choose what starts the automation, add a task and test it with sample data." },
};

function subscribe(listener: () => void) {
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

export function GettingStarted({
  projects,
  services,
  userId,
  onNavigate,
  onLaunch,
  canAddAi = false,
  hasEnvironment = projects.some(project => project.environments.length > 0),
  forceGuide = false,
  onDismiss,
}: {
  projects: ProjectNode[];
  services: Service[];
  userId: string | null;
  onNavigate: (item: OnboardingItem) => void;
  onLaunch?: (goal: OnboardingGoal, plan?: AiPlan) => void;
  canAddAi?: boolean;
  hasEnvironment?: boolean;
  forceGuide?: boolean;
  onDismiss?: () => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  const storedDismissal = useSyncExternalStore(
    subscribe,
    () => isOnboardingDismissed(userId),
    () => false,
  );
  const checklist = getOnboardingChecklist(projects, services);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [goal, setGoal] = useState<OnboardingGoal>("app");
  const [plan, setPlan] = useState<AiPlan>(DEFAULT_AI_PLAN);
  const [skipAi, setSkipAi] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const previousStep = useRef(step);
  useEffect(() => {
    if (forceGuide || previousStep.current !== step) title.current?.focus();
    previousStep.current = step;
  }, [step, forceGuide]);

  if (!forceGuide && (dismissed || storedDismissal || checklist.complete)) return null;
  const scope = { hasProject: projects.length > 0, hasEnvironment, canAddAi };
  const target = onboardingDestination(goal, scope);
  const aiTarget = onboardingDestination("ai", scope);
  const privacy = PRIVACY_TIERS.find(tier => tier.id === plan.tier)?.label;
  const model = plan.tier === "local" && findAiPreset(plan.presetId)?.name;

  function launch(destination: keyof typeof destinations) {
    if (destination === "project" || destination === "environment") {
      onNavigate({ id: destination, label: destinations[destination].label, done: false });
    } else if (destination !== "access") {
      onLaunch?.(destination, destination === "ai" ? plan : undefined);
    }
  }

  return (
    <aside aria-label="Getting started" className="sy-card sy-platform relative my-5">
      <button
        type="button"
        aria-label="Dismiss getting started"
        onClick={() => {
          dismissOnboarding(userId);
          setDismissed(true);
          onDismiss?.();
        }}
        className="absolute top-3 right-3 z-10 grid size-10 place-items-center rounded-lg text-fg-muted hover:bg-surface-hover hover:text-fg"
      >
        <X className="size-4" aria-hidden="true" />
      </button>

      {onLaunch && (
        <div className="mb-3 space-y-4 border-b border-border-strong pb-5">
          <div className="pr-10">
            <div className="flex flex-wrap items-center gap-3 text-xs font-medium text-fg-muted">
              <span>Getting started · Step {step} of 3</span>
              <span aria-hidden="true" className="flex gap-1">
                {steps.map((name, index) => (
                  <span key={name} className={`h-1 w-6 rounded-full ${index < step ? "bg-brand" : "bg-border-strong"}`} />
                ))}
              </span>
            </div>
            <h2 ref={title} tabIndex={-1} className="mt-2 text-xl font-semibold tracking-tight outline-none">
              {steps[step - 1]}
            </h2>
          </div>

          {step === 1 && (
            <div className="sy-stagger grid gap-3 md:grid-cols-3">
              {goals.map(({ id, title, hint, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  className="group flex min-w-0 items-start gap-3 rounded-xl border border-border-strong bg-surface p-4 text-left hover:border-border-control hover:bg-surface-hover"
                  onClick={() => {
                    setGoal(id);
                    setStep(2);
                  }}
                >
                  <Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-violet" />
                  <span className="grow text-sm font-semibold">
                    {title}
                    <span className="mt-1 block text-xs leading-5 font-normal text-fg-muted">{hint}</span>
                  </span>
                  <ArrowRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-muted group-hover:text-fg" />
                </button>
              ))}
            </div>
          )}

          {step === 2 && (
            <div className="sy-enter space-y-4">
              {goal !== "ai" && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="sy-muted">AI is optional. You can set it up separately or keep going without it.</p>
                  <button type="button" className="sy-button" onClick={() => { setSkipAi(true); setStep(3); }}>
                    Continue without AI
                  </button>
                </div>
              )}
              <AiPlanner value={plan} onChange={setPlan} modelsOnly />
            </div>
          )}

          {step === 3 && (
            <div className="sy-enter space-y-3">
              <div>
                <h3 className="text-sm font-semibold">{goals.find(item => item.id === goal)?.title}</h3>
                <p className="sy-muted mt-1">{destinations[target].detail}</p>
              </div>
              {!skipAi && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface p-3 text-sm">
                  <div>
                    <p className="font-medium">{privacy}{model && <> · {model}</>}{plan.turboQuant && model && " · TurboQuant"}</p>
                    <p className="mt-1 text-xs text-fg-muted">
                      {goal === "ai" ? "This is a plan. You still need to verify your connection." :
                        "AI connects separately. Opening the editor or a template won’t apply this plan."}
                    </p>
                  </div>
                  {goal !== "ai" && target === goal && (
                    <button type="button" className="sy-button" onClick={() => launch(aiTarget)}
                      disabled={aiTarget === "access"}>
                      {aiTarget === "ai" ? "Set up AI first" : destinations[aiTarget].label}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {step !== 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <button type="button" className="sy-button" onClick={() => setStep(step === 3 ? 2 : 1)}>
                <ArrowLeft aria-hidden="true" className="size-4" /> Back
              </button>
              {step === 2 ? (
                <button type="button" className="sy-primary" onClick={() => { setSkipAi(false); setStep(3); }}>
                  Review AI plan <ArrowRight aria-hidden="true" className="size-4" />
                </button>
              ) : (
                <button type="button" className="sy-primary" disabled={target === "access"} onClick={() => launch(target)}>
                  {destinations[target].label} <ArrowRight aria-hidden="true" className="size-4" />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <details className={onLaunch ? "" : "pr-10"}>
        <summary className="rounded-md py-1.5 text-sm font-medium">
          Setup checklist
          <span aria-live="polite" className="ml-3 inline-block text-xs font-normal text-fg-muted">
            {checklist.completedCount} of {checklist.items.length} complete
          </span>
        </summary>
        <ul className="mt-2 grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
          {checklist.items.map(item => (
            <li key={item.id}>
              <button type="button" onClick={() => onNavigate(item)}
                className="flex min-h-10 w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-surface">
                {item.done
                  ? <CheckCircle2 className="size-4 shrink-0 text-ok" aria-hidden="true" />
                  : <Circle className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />}
                <span className="sr-only">{item.done ? "Complete: " : "To do: "}</span>
                {item.label}
              </button>
            </li>
          ))}
        </ul>
      </details>
    </aside>
  );
}
