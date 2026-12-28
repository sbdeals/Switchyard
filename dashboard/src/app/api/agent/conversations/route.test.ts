import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/agent/lib/core/owner", () => ({ ownerOrRefusal: async () => ({ email: "ada@example.test", name: "Ada", role: "owner" }) }));
vi.mock("@/agent/lib/assistant/engine", () => ({ leaveTalk: async () => {}, isAnswering: () => false }));
vi.mock("@/agent/lib/assistant/runtime", () => ({ isConnected: () => false, line: () => new Promise(() => {}) }));

import { addMessage, createConversation, getConversation } from "@/agent/lib/assistant/conversations";
import { listActivity } from "@/agent/lib/core/activity";
import { closeDb } from "@/agent/lib/core/db";
import { DELETE } from "./[id]/route";
import { GET } from "./route";

beforeEach(() => { vi.stubEnv("SWITCHYARD_DB", ":memory:"); closeDb(); });
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

const list = async (search = "") => {
  const { conversations, more } = await (await GET(new Request(`http://switchyard.test/api/agent/conversations${search}`))).json() as { conversations: { title: string }[]; more: boolean };
  return [conversations.length, conversations[0]?.title, more];
};
const remove = (id: string) => DELETE(new Request(`http://switchyard.test/api/agent/conversations/${id}`, { method: "DELETE" }), { params: Promise.resolve({ id }) });

describe("earlier conversations", () => {
  it("come a hundred at a time, and say whether there are more", async () => {
    expect(await list()).toEqual([0, undefined, false]);
    for (let i = 1; i <= 101; i++) createConversation({ title: `Talk ${i}` });
    expect(await list()).toEqual([100, "Talk 101", true]);
    expect(await list("?limit=200")).toEqual([101, "Talk 101", false]);
    for (const odd of ["?limit=-1", "?limit=x", "?limit="]) expect(await list(odd)).toEqual([100, "Talk 101", true]);
  });

  it("are gone when they are deleted, and only that it was done is written down", async () => {
    const { id } = createConversation({ title: "A present for Nora" });
    addMessage({ conversationId: id, role: "owner", content: "What could I give Nora?" });
    expect((await remove(id)).status).toBe(200);
    expect(getConversation(id)).toBeNull();
    const [line, ...rest] = listActivity({ limit: 5 });
    expect(rest).toEqual([]);
    expect(line).toMatchObject({ title: "Deleted a conversation", result: "done", actor: { kind: "owner", name: "Ada" } });
    expect(JSON.stringify(line)).not.toContain("Nora");
    expect((await remove(id)).status).toBe(404);
    expect(listActivity({ limit: 5 })).toHaveLength(1);
  });
});
