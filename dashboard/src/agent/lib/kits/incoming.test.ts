import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const addPaper = vi.hoisted(() => vi.fn());
vi.mock("./papers", () => ({ addPaper, linkTo: (id: number) => `http://papers.localhost/documents/${id}/details` }));

import { closeDb } from "../core/db";
import { incomingPapers, takePaper } from "./incoming";
import { changePart } from "./state";

const setUp = (composeId: string) => changePart("papers", { where: "here", state: "ready", ids: {}, composeId, appName: "papers-x1", domain: { host: "papers.localhost", https: false, certificateType: "none" }, folders: [], screens: null });
beforeEach(closeDb);

it("lists what was put into the app that is there, and nothing of one that is gone", async () => {
  setUp("c1");
  addPaper.mockResolvedValue({ read: Promise.resolve({ id: 7, title: "Power bill", already: false }) });
  await takePaper("bill.pdf", Buffer.from("x"), { kind: "owner", name: "Sam" });
  await vi.waitFor(() => expect(incomingPapers()).toMatchObject([{ name: "bill.pdf", state: "in", title: "Power bill", url: "http://papers.localhost/documents/7/details" }]));
  changePart("papers", null);
  expect(incomingPapers()).toEqual([]);
  setUp("c2");
  expect(incomingPapers()).toEqual([]);
});
