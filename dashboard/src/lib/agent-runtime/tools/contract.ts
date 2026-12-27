import type { ServiceContextNode, UnifiedContextSnapshot } from "../../context-graph/types";
import type { AgentDriverId } from "../types";

export interface ToolContext {
  projectId: string;
  /** The environment the user selected, when the conversation is scoped to one. */
  environmentId?: string;
  /** Choose an authorized environment by ID or name, fail on ambiguity. */
  environment: (ref?: string) => string;
  projectName: string;
  organizationId?: string;
  actorId: string;
  role: "owner" | "admin" | "editor" | "viewer" | "member" | "unknown";
  driverId: AgentDriverId;
  sessionId: string;
  callId: string;
  /** Fresh server-authorized workspace, already filtered to the active conversation. */
  snapshot: UnifiedContextSnapshot;
  /** Resolve an unambiguous service name or ID in this scope, or throw. */
  service: (ref: string) => ServiceContextNode;
  signal: AbortSignal;
  redact: (text: string) => string;
  /** Private form answers supplied by the user, never by the model. Not persisted. */
  fields: Readonly<Record<string, string>>;
  /** Resource fingerprint captured when the user reviewed this operation. */
  expectedStamp?: string;
  /** Read limited metadata for a prior call in this chat. */
  requestStatus: (id: string) => string | undefined;
}

export type ToolInput = Record<string, unknown>;
export interface ToolResult {
  text: string;
  /** False means a partial or failed outcome. */
  ok?: boolean;
}
export type ToolHandler = (input: ToolInput, ctx: ToolContext) => Promise<ToolResult>;
export type ToolHandlers = Record<string, ToolHandler>;
