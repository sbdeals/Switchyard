/** One conversation as the page shows it. */
import "server-only";
import { all } from "../core/db";
import { getApproval } from "../core/approvals";
import type { Approval, Conversation, Message } from "../core/types";
import { asWritten, getConversation, listMessages } from "./conversations";

/** Its newest messages, or those `before` one of them. `earlier`: there are more in front of these. */
export function loadConversation(id: string, before?: string, most = 200): { conversation: Conversation; messages: Message[]; earlier: boolean; approvals: Approval[] } | null {
  const conversation = getConversation(id);
  if (!conversation) return null;
  const approvals = all<{ id: string }>("SELECT id FROM approvals WHERE conversation_id = ? ORDER BY id", id)
    .flatMap((row) => getApproval(row.id) ?? []);
  const messages = listMessages(id, most + 1, before);
  return { conversation, messages: messages.slice(-most).map(asWritten), earlier: messages.length > most, approvals };
}
