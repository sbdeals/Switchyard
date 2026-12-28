import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
const assistant = vi.hoisted(() => ({ info: { on: true, name: "Friday" } as { on: boolean; name: string; brain?: { label: string; local: boolean } } | null }));
vi.mock("@/agent/components/shell/assistant", () => ({ useAssistant: () => assistant }));

import type { Job } from "@/agent/lib/core/types";
import type { KitView, PartView } from "@/agent/lib/kits/types";
import { Kit } from "./Kit";

const GB = 1024 ** 3;
const part = (id: PartView["id"], more: Partial<PartView> = {}): PartView => ({ id, state: "none", where: "here", left: false, url: null, appId: null, starting: false, trouble: "", called: "", folders: [], screens: null, ...more });
const films = (more: Partial<PartView> = {}) => part("films", { state: "ready", url: "http://films.lan", appId: "c1", ...more });
const room = (more: Partial<KitView["room"]> = {}): KitView["room"] => ({ needs: { films: { disk: 2.5 * GB, memory: 0.4 * GB }, lights: { disk: 3.7 * GB, memory: 0.4 * GB } }, free: { disk: 200 * GB, memory: 9 * GB }, possible: true, ...more });
const job = (more: Partial<Job>): Job => ({ id: "j", kind: "kit", subject: "home", title: "Setting up Home", state: "running", progress: 0.3, note: "Jellyfin: starting it", error: null, startedAt: 0, finishedAt: Infinity, ...more }) as Job;
/** The words on the page, and the buttons that can be pressed. */
function page(parts: PartView[], { more = {}, now, at = Infinity }: { more?: Partial<KitView["room"]>; now?: Job; at?: number } = {}) {
  const [html, hidden = ""] = renderToStaticMarkup(createElement(Kit, { id: "home", kit: { id: "home", room: room(more), parts }, at, job: now, reload: async () => {} })).replace(/&#x27;/g, "'").split('<div hidden=""');
  const words = (piece: string) => piece.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return { text: words(html), hidden: words(hidden), buttons: [...html.matchAll(/<button(?![^>]*disabled="")[^>]*>(.*?)<\/button>/g)].map(([, inside]) => words(inside)).filter(Boolean), links: [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map(([, href]) => href) };
}

describe("a kit on the page", () => {
  it("says what is in it and what it takes, with one button", () => {
    const { text, buttons } = page([part("films"), part("lights")]);
    for (const words of ["with Jellyfin", "with Home Assistant", "needs 6.2 GB , 200 GB free", "needs 0.8 GB , 9.0 GB free", "It fetches 1.4 GB first"]) expect(text).toContain(words);
    expect(buttons).toEqual(["I have one already", "I have one already", "Set up Home"]);
  });

  it("says before what a Mac or Windows computer can't do, and offers to connect", () => {
    const { text, buttons } = page([part("films"), part("lights")], { more: { possible: false } });
    expect(text).toContain("lamps and televisions at home can't be reached from there");
    expect(buttons).toEqual(["Connect your Jellyfin", "Connect your Home Assistant"]);
  });

  it("doesn't let anybody fill the disk", () => {
    const { text, buttons } = page([part("films"), part("lights")], { more: { free: { disk: 5 * GB, memory: 9 * GB } } });
    expect(text).toContain("Only 5.0 GB are free now. Make room first, or leave a part out.");
    expect(buttons).not.toContain("Set up Home");
  });

  it("goes on with one that stopped halfway, and with what an earlier one left", () => {
    const { text, buttons } = page([part("films", { state: "half" }), part("lights", { left: true })]);
    expect(text).toContain("Setting it up stopped halfway. Nothing is lost");
    expect(text).toContain("What an earlier Home Assistant had in it is still on this computer.");
    expect(buttons).toEqual(["Take it off again", "I have one already", "Delete what is left", "Go on"]);
  });

  it("shows how far it is, and no second button", () => {
    const { text, buttons, hidden } = page([part("films"), part("lights")], { now: job({}) });
    expect(text).toContain("Setting up Home · Jellyfin: starting it 30%");
    expect(buttons).toEqual([]);
    expect(text).toContain("You can leave this page.");
    // What was typed into it is still there if it doesn't work.
    expect(hidden).toContain("Set up Home");
    const off = page([part("films", { state: "half" }), part("lights")], { now: job({ title: "Taking Jellyfin off", progress: null, note: "" }) });
    expect(off.text).toContain("Taking Jellyfin off");
    expect(off.text).not.toMatch(/stopped halfway|nothing is lost/);
    expect(off.buttons).toEqual([]);
    expect(page([part("films"), part("lights")], { now: job({ state: "failed", error: "Jellyfin could not be fetched." }) }).text).toContain("Jellyfin could not be fetched.");
    expect(page([films(), part("lights")], { now: job({ state: "done", note: "214 films found" }) }).text).toContain("214 films found.");
  });

  it("waits for the news after a job, before it says how things stand", () => {
    const over = (at: number) => page([part("films", { state: "half" }), part("lights")], { now: job({ state: "done", finishedAt: 5 }), at }).text;
    expect(over(4)).not.toContain("stopped halfway");
    expect(over(5)).toContain("stopped halfway");
  });

  it("doesn't bring up again what went well before the page was opened, only what failed", () => {
    expect(page([films(), part("lights")], { now: job({ state: "done", note: "2 films found", finishedAt: 1 }) }).text).not.toContain("2 films found");
    expect(page([part("films"), part("lights")], { now: job({ state: "failed", error: "Jellyfin could not be fetched.", finishedAt: 1 }) }).text).toContain("could not be fetched");
    expect(page([films({ trouble: "It isn't running." }), part("lights")], { now: job({ state: "done", note: "Jellyfin is ready" }) }).text).not.toContain("Jellyfin is ready");
  });

  it("then opens it, and asks the assistant about it, if it is there", () => {
    const { text, buttons, links } = page([films({ folders: [{ name: "Videos", path: "/home/sam/Videos" }] }), part("lights")]);
    expect(links).toEqual(["http://films.lan", "/agent/apps?service=c1"]);
    expect(buttons).toEqual(["Ask Friday about it", "Don’t show it", "Show a folder of this computer", "Watch on a television", "Name and password", "Take it off", "I have one already", "Set up Home Assistant", "“Which films do I have that are shorter than two hours?”"]);
    // Nothing about lamps while there are none.
    expect(text).not.toContain("cozy");
    assistant.info = { on: false, name: "Friday" };
    expect(page([films(), part("lights")]).buttons).not.toContain("Ask Friday about it");
    assistant.info = { on: true, name: "Friday" };
  });

  it("says where the papers go, for the brain that is in use", () => {
    const office = () => renderToStaticMarkup(createElement(Kit, { id: "office", kit: null, job: undefined, reload: async () => {} }));
    expect(office()).toContain("They stay on this computer.");
    assistant.info = { on: true, name: "Friday", brain: { label: "Granite 4 on this computer", local: true } };
    expect(office()).toContain("They stay on this computer.");
    // LM Studio can hand its work to another computer of the owner's.
    assistant.info = { on: true, name: "Friday", brain: { label: "Granite 4 in LM Studio", local: true, elsewhere: true } };
    expect(office()).toContain("They stay on your own computers.");
    assistant.info = { on: true, name: "Friday", brain: { label: "GPT-5.5 from OpenAI", local: false } };
    expect(office()).toContain("They stay on this computer, but Friday thinks with GPT-5.5 from OpenAI, so what it reads in them is sent there.");
    assistant.info = { on: true, name: "Friday" };
  });

  it("says what is wrong, and offers what helps", () => {
    const broken = page([films({ trouble: "Jellyfin isn't running." }), part("lights")]);
    expect(broken.text).toContain("Jellyfin isn't running.");
    expect(broken.buttons).toContain("Repair it");
    expect([broken.links, broken.buttons.includes("Ask Friday about it")]).toEqual([["/agent/apps?service=c1"], false]);
    expect(page([films({ starting: true }), part("lights")]).text).toContain("Jellyfin is starting.");
    // Nobody can repair from here what stands somewhere else.
    const theirs = page([films({ where: "theirs", called: "Attic", appId: null, trouble: "It doesn't answer." }), part("lights")]);
    expect(theirs.text).toContain("Attic, the Jellyfin you have");
    expect(theirs.buttons).not.toContain("Repair it");
    expect(theirs.buttons).toContain("Disconnect");
  });
});
