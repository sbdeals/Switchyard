import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError } from "@/lib/api-client";
import { SESSION_EXPIRED_MESSAGE } from "@/lib/action-call";
import { isSessionExpired, subscribeSessionExpiry } from "@/lib/session-expiry";
import {
  isAgentAccess, isToolRules, normalizeAgentName, sameToolRules, type AgentAccess, type AgentSettings, type ToolRules,
} from "@/lib/agent-runtime/preferences-types";
import { request } from "./agent-transport";

interface State {
  scope: string;
  settings: AgentSettings | null;
  loading: boolean;
  error: string;
}

function checked(value: AgentSettings): AgentSettings {
  const { name, access, revision, canEdit, toolRules = {}, reviewFullAccess } = value;
  if (typeof name !== "string" || normalizeAgentName(name) !== name || !isAgentAccess(access)
    || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)
    || !isToolRules(toolRules) || (access === "full" && value.toolRules === undefined) || typeof canEdit !== "boolean"
    || (!canEdit && (access !== "read" || Object.keys(toolRules).length))
    || (reviewFullAccess !== undefined && (reviewFullAccess !== true || access !== "ask" || Object.keys(toolRules).length))) {
    throw new Error("Invalid agent settings.");
  }
  return {
    name, access, revision, canEdit,
    ...(value.toolRules ? { toolRules } : {}),
    ...(reviewFullAccess ? { reviewFullAccess } : {}),
  };
}

function message(cause: unknown, fallback: string) {
  if (cause instanceof ApiError) {
    if (cause.status === 401) return SESSION_EXPIRED_MESSAGE;
    if (cause.status === 403) return "Access denied. Reload to check your permissions.";
    if (cause.status === 409) return "Agent settings changed. Reload to review the current access.";
  }
  return fallback;
}

/** The verified revision belongs to this project and role. Never cache it in browser storage. */
export function useAgentSettings(projectId: string) {
  const expired = useSyncExternalStore(subscribeSessionExpiry, isSessionExpired, () => false);
  const [generation, setGeneration] = useState(0);
  const scope = JSON.stringify([projectId, generation, expired]);
  const [state, setState] = useState<State>();
  const active = useRef<AbortController | null>(null);
  const verified = useRef<AgentSettings | null>(null);
  const settings = state?.scope === scope ? state.settings : null;
  const loading = !!projectId && !expired && (state?.scope !== scope || state.loading);
  const error = expired ? SESSION_EXPIRED_MESSAGE : state?.scope === scope ? state.error : "";
  if (state && state.scope !== scope) setState(undefined);

  useEffect(() => {
    if (!projectId || expired) return;
    const controller = new AbortController();
    active.current = controller;
    const query = new URLSearchParams({ projectId });
    request<AgentSettings>(`/api/agent-settings?${query}`, controller.signal)
      .then(checked)
      .then((result) => {
        if (controller.signal.aborted) return;
        verified.current = result;
        setState({ scope, settings: result, loading: false, error: "" });
      }).catch((cause) => {
        if (controller.signal.aborted) return;
        setState({ scope, settings: null, loading: false, error: message(cause, "Could not load agent settings.") });
      }).finally(() => {
        if (active.current === controller) active.current = null;
      });
    return () => {
      active.current?.abort();
      active.current = null;
      verified.current = null;
    };
  }, [scope, projectId, expired]);

  function reload() {
    if (active.current || expired) return;
    verified.current = null;
    setGeneration((current) => current + 1);
  }

  async function save(name: string, access: AgentAccess, toolRules: ToolRules = settings?.toolRules ?? {}): Promise<boolean> {
    if (active.current || !settings || verified.current !== settings || isSessionExpired()) return false;
    const normalized = normalizeAgentName(name);
    if (!normalized || !isAgentAccess(access) || !isToolRules(toolRules)
      || (!settings.canEdit && (access !== "read" || Object.keys(toolRules).length))) {
      setState({ scope, settings, loading: false, error: normalized
        ? "You cannot select this access level." : "Use a name with 1 to 24 visible characters." });
      return false;
    }
    const controller = new AbortController();
    active.current = controller;
    setState({ scope, settings, loading: true, error: "" });
    try {
      const result = checked(await request<AgentSettings>("/api/agent-settings", controller.signal, {
        projectId, name: normalized, access, revision: settings.revision, toolRules,
      }));
      controller.signal.throwIfAborted();
      if (result.name !== normalized || result.access !== access || result.canEdit !== settings.canEdit
        || result.reviewFullAccess || !sameToolRules(result.toolRules, toolRules)) throw new Error("Unconfirmed settings.");
      verified.current = result;
      setState({ scope, settings: result, loading: false, error: "" });
      return true;
    } catch (cause) {
      if (!controller.signal.aborted) {
        const invalid = cause instanceof ApiError && cause.status === 400;
        verified.current = invalid ? settings : null;
        setState({ scope, settings: verified.current, loading: false, error: invalid
          ? "Check the agent name and access level."
          : message(cause, "Could not confirm the save. Reload to check agent settings.") });
      }
      return false;
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  return { settings, loading, error, save, reload };
}
