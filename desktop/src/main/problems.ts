import type { UiState } from "./orchestrator.js";

/** The messages are also the command line's. Here, buttons do what they say to type there. */
const BUTTONS: [RegExp, string][] = [
  [/ \(`switchyard up`\)/g, ""],
  [/Re-run `switchyard up`/g, "Try again"],
  [/re-run `switchyard up`/g, "try again"],
  [/Run `switchyard up`/g, "Start Switchyard"],
  [/run `switchyard down --purge`/g, "start over"],
  [/choose another one with `switchyard up --dokploy-port \d+`/g, "close that program and try again"],
];

/** What the person reads when something didn't work. `purge`: they had chosen to start over. */
export function explain(message: string, purge = false): NonNullable<UiState["error"]> {
  const text = BUTTONS.reduce((text, [command, button]) => text.replace(command, button), message);
  const log = { id: "logs", label: "Show the log" };
  if (purge) {
    return {
      title: "Not everything is gone yet",
      message: text,
      actions: [{ id: "freshStart", label: "Try again…", kind: "danger" }, { id: "start", label: "Start Switchyard" }, log],
    };
  }
  if (/data from an earlier install/i.test(message)) {
    return {
      title: "There is data from an earlier install",
      message: "Switchyard was here before, but the password for its old data is gone. If you keep that data, it gets a new one. " +
        "Your account and your projects stay. You may have to deploy your apps again, and type in some of their variables.",
      actions: [{ id: "forceKeepData", label: "Keep the old data", kind: "primary" }, { id: "freshStart", label: "Start over…", kind: "danger" }, log],
    };
  }
  return {
    title: /Docker Swarm's certificate/i.test(message) ? "Docker Swarm needs a valid certificate"
      : /did not converge|did not serve HTTP|did not answer|didn't (start|answer)/i.test(message) ? "The stack is taking too long"
      : /can't talk to Dokploy/i.test(message) ? "The dashboard can't reach Dokploy" : "Something needs attention",
    message: text,
    actions: [
      { id: "retry", label: "Try again", kind: "primary" },
      ...(/start over/.test(text) ? [{ id: "freshStart", label: "Start over…", kind: "danger" } as const] : []),
      log,
    ],
  };
}
