import { presets, staticOutputs, type PublisherCommand } from "./model";

export class PublisherError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

const invalid = () => new PublisherError("Check the publisher settings and try again.");

/** A preset controls all executable settings. Do not accept shell commands or free-form output paths. */
export function publisherCommand(value: unknown): PublisherCommand {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw invalid();
  }
  const fields = value as Record<string, unknown>;
  const { action, appId, domainId, framework, output, threshold, minutes, releaseId, redirect } = fields;
  if (!validId(appId)) throw invalid();
  const exact = (...keys: string[]) => {
    const allowed = ["action", "appId", ...keys];
    if (Object.keys(fields).length !== allowed.length || !allowed.every(key => Object.hasOwn(fields, key))) throw invalid();
  };
  switch (action) {
    case "publish":
      exact("framework", "output");
      if (framework !== "nextjs" && framework !== "vite" && framework !== "astro" && framework !== "static") throw invalid();
      if (typeof output !== "string" || (framework === "static"
        ? !staticOutputs.some(folder => folder === output)
        : output !== presets[framework].output)) {
        throw new PublisherError("Choose a supported output folder for this preset.");
      }
      return { action, appId, framework, output };
    case "check":
      exact("domainId", "redirect");
      if (!validId(domainId) || (redirect !== "none" && redirect !== "apex" && redirect !== "www")) throw invalid();
      return { action, appId, domainId, redirect };
    case "probe":
      exact("domainId", "threshold");
      if (!validId(domainId) || typeof threshold !== "number" || !Number.isInteger(threshold) || threshold < 1 || threshold > 10) throw invalid();
      return { action, appId, domainId, threshold };
    case "preview":
      exact("domainId", "minutes");
      if (!validId(domainId) || typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw invalid();
      return { action, appId, domainId, minutes };
    case "rollback":
      exact("releaseId");
      if (!validId(releaseId)) throw invalid();
      return { action, appId, releaseId };
    default:
      throw invalid();
  }
}
