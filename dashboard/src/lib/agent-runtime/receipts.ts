import "server-only";
import { z } from "zod";
import { CONTEXT_ID } from "../context-graph/project";
import { isToolName, type ToolName } from "./tools/catalog";
import { RECEIPT_LIMIT } from "./types";

const roles = ["owner", "admin", "editor", "viewer", "member", "unknown"] as const;
export function receiptRole(value: unknown) {
  return roles.find(role => role === value) ?? "unknown";
}

// A chat belongs to exactly one principal. Only that same principal can
// initiate and decide its actions. Legacy sessions may lack an account ID.
const id = z.string().regex(CONTEXT_ID);
const metadata = {
  approvalId: z.uuidv4(),
  actorId: id.nullable(),
  role: z.enum(roles),
  organizationId: id.optional(),
  projectId: id,
  targetId: id,
  decision: z.enum(["approved", "direct", "rejected"]),
  decidedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().optional(),
  outcome: z.enum(["unconfirmed", "not_sent", "acknowledged", "failed"]),
};
const legacyReceipt = z.strictObject({
  ...metadata,
  environmentId: id,
  targetType: z.enum(["application", "compose", "postgres", "mysql", "mariadb", "mongo", "redis", "template"]),
  templateVersion: z.string().regex(/^[\w.+-]{1,80}$/).optional(),
  operation: z.enum(["service.deploy", "service.restart", "env.update", "blueprint.apply"]),
});

// Tool arguments, previews and results can contain private data. Retain only
// the catalog operation and the conversation's authorized scope.
const toolReceipt = z.strictObject({
  ...metadata,
  environmentId: id.optional(),
  targetType: z.literal("project"),
  templateVersion: z.never().optional(),
  operation: z.custom<ToolName>(isToolName),
}).refine(entry => entry.targetId === entry.projectId);

export const actionReceipt = z.discriminatedUnion("targetType", [legacyReceipt, toolReceipt]);
export type ActionReceipt = z.infer<typeof actionReceipt>;
export const receiptHistory = z.array(actionReceipt).max(RECEIPT_LIMIT);
