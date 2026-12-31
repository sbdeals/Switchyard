import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Sound } from "./ear";

/** A microphone, a loudspeaker and a server that understands, all pretended. Sound carries the number of the word it is. */
const world = vi.hoisted(() => ({
  ears: [] as { hears: (sound: { samples: Int16Array<ArrayBuffer>; loud: number }) => void; lost: (problem: string) => void; open: boolean }[],
  words: [""],
  /** How many pieces of sound were sent at once. */
  sent: [] as number[],
  lastRecognition: null as AbortSignal | null,
  malformed: false,
  problem: { ear: "", server: "" },
  /** How long the server needs to understand something. */
  takes: 120,
  opens: Promise.resolve(),
  allowed: "granted",
  mouth: null as unknown as { queue: string[]; said: string[]; volume: number; busy: boolean; begins(): void; ends(problem?: string): void },
}));
vi.mock("./ear", async (original) => ({
  ...(await original<object>()),
  openEar: async (hears: never, lost: never) => {
    await world.opens;
    if (world.problem.ear) throw new Error(world.problem.ear);
    const ear = { hears, lost, open: true, close: () => { ear.open = false; } };
    world.ears.push(ear);
    return ear;
  },
}));
vi.mock("./mouth", () => ({
  pause: (ms: number) => new Promise((next) => setTimeout(next, ms)),
  Mouth: class {
    queue: string[] = []; said: string[] = []; volume = 1; busy = false;
    constructor(private readonly on: { soon(): void; requested(): void; begins(): void; ends(problem: string | null): void }) { world.mouth = this; }
    say(sentences: string[]) { this.queue.push(...sentences); this.said.push(...sentences); if (sentences.length && !this.busy) { this.busy = true; this.on.soon(); this.on.requested(); } }
    begins() { this.on.begins(); }
    ends(problem = "") { this.busy = false; this.queue = []; this.on.ends(problem || null); }
    hush() { this.busy = false; this.queue = []; this.volume = 1; }
    soften(to: number) { this.volume = to; }
    lately() { return this.queue.join(" "); }
    level() { return 0.5; }
    unlock() {}
  },
}));
vi.mock("./voice-call", async (original) => ({
  ...(await original<object>()),
  voiceCall: async (_: string, body: { parts: Int16Array[] }, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (body.parts.length) { world.sent.push(body.parts.length); world.lastRecognition = signal; }
    await new Promise((next) => setTimeout(next, world.takes));
    if (world.problem.server) throw new Error(world.problem.server);
    if (world.malformed) return { json: async () => ({ text: "unusable" }) };
    const numbers = body.parts.map(([first]) => first), last = numbers.findLastIndex((word) => word > 0);
    const text = numbers.filter((word, i) => word > 0 && word !== numbers[i - 1]).map((word) => world.words[word]).join(" ");
    return { json: async () => ({ text, quiet: (numbers.length - 1 - last) * 0.04 }) };
  },
}));
vi.stubGlobal("Blob", class { constructor(public parts: Int16Array[]) {} });

import { Voice } from "./voice";

const sent: string[] = [];
let arrives = true, stopped = 0;
let voice: Voice;
const now = () => voice.look();
const openEars = () => world.ears.filter(({ open }) => open).length;

/** A word is not equally loud from beginning to end. */
const SYLLABLES = [0.9, 1, 0.8, 0.45, 0.2, 0.7, 1, 0.9, 0.5, 0.25];
const hears = async (word: number, loudness: number, ms: number) => {
  for (let done = 0; done < ms; done += 40) {
    const loud = word ? loudness * SYLLABLES[(done / 40) % 10] : loudness;
    const sound: Sound = { samples: new Int16Array(new ArrayBuffer(2)).fill(word), loud };
    for (const ear of world.ears) if (ear.open) ear.hears(sound);
    await vi.advanceTimersByTimeAsync(40);
  }
};
/** Two or three words a second. */
const person = async (text: string, loud = 0.08) => { for (const word of text.split(" ")) await hears(world.words.push(word) - 1, loud, 400); };
const quiet = (ms: number) => hears(0, 0.001, ms);
const click = async () => { voice.press(); voice.release(); await vi.advanceTimersByTimeAsync(20); };
/** Clicks, says it, and waits until it was sent. */
const ask = async (text: string) => { await click(); await quiet(200); await person(text); await quiet(1_200); };
const writes = (id: string, content: string, { finished = false, steps = 0, speak = "spoken" as "always" | "spoken" | "never" } = {}) => voice.follow(id, content, { finished, steps, speak });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { hidden: false });
  vi.stubGlobal("navigator", { permissions: { query: async () => ({ state: world.allowed }) } });
  Object.assign(world, { ears: [], words: [""], sent: [], lastRecognition: null, malformed: false, problem: { ear: "", server: "" }, takes: 120, opens: Promise.resolve(), allowed: "granted" });
  sent.length = stopped = 0;
  arrives = true;
  voice = new Voice({ name: () => "Friday", heard: async (text) => { sent.push(text); return arrives; }, stop: () => { stopped++; } });
  voice.enter("one");
  writes("old", "It was like this before.", { finished: true });
});

describe("the person has the word", () => {
  it("sends what was said within a second, and closes the microphone", async () => {
    await click();
    expect(now().state).toBe("opening");
    await quiet(200);
    expect(now().state).toBe("listening");
    await person("Is Jellyfin running?");
    await quiet(960);
    expect(sent).toEqual(["Is Jellyfin running?"]);
    expect(now()).toMatchObject({ state: "off", waits: true, heard: "" });
    expect(openEars()).toBe(0);
  });

  it("shows the words while they are said", async () => {
    await click();
    await person("Please tell me how full the");
    expect(now().heard).toMatch(/^Please tell me/);
    expect(sent).toEqual([]);
  });

  it("listens until the button is let go, through any pause", async () => {
    voice.press();
    await quiet(200);
    expect(now().held).toBe(true);
    await person("Restart Jellyfin");
    await quiet(4_000);
    await person("and Immich");
    expect(sent).toEqual([]);
    voice.release();
    await quiet(600);
    expect(sent).toEqual(["Restart Jellyfin and Immich"]);
  });

  it("goes on as after a click when the button is let go before the microphone is there", async () => {
    let open = () => {};
    world.opens = new Promise((next) => { open = next; });
    voice.press();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(now()).toMatchObject({ state: "opening", asks: true });
    voice.release();
    open();
    await vi.advanceTimersByTimeAsync(20);
    await person("Is everything fine?");
    await quiet(1_200);
    expect(sent).toEqual(["Is everything fine?"]);
  });

  it("sends at once after a second click", async () => {
    await click();
    await person("How full is the disk");
    await click();
    await quiet(200);
    expect(sent).toEqual(["How full is the disk"]);
  });

  it("closes a microphone that opens when nobody wants it any more", async () => {
    let open = () => {};
    world.opens = new Promise((next) => { open = next; });
    await click();
    voice.stop();
    open();
    await vi.advanceTimersByTimeAsync(20);
    expect(openEars()).toBe(0);
    expect(now().state).toBe("off");
  });

  it("puts long talk down in parts, without losing or doubling a word", async () => {
    await click();
    const text: string[] = [];
    for (let i = 0; i < 12; i++) {
      const sentence = `Number ${i} is a sentence.`;
      text.push(sentence);
      await person(sentence);
      await quiet(480);
    }
    await quiet(1_000);
    expect(sent).toEqual([text.join(" ")]);
    expect(Math.max(...world.sent) * 0.04).toBeLessThan(10);
  });

  it("says so when nobody was heard after a click", async () => {
    await click();
    await quiet(10_100);
    expect(now()).toMatchObject({ state: "off", hint: expect.stringContaining("I didn't hear anything.") });
    expect(sent).toEqual([]);
  });

  it.each([["ear", "There is no microphone."], ["server", "Voice has to be downloaded again."]] as const)("says why it can't: %s", async (what, problem) => {
    world.problem[what] = problem;
    await click();
    await person("Is Jellyfin running?");
    expect(now()).toMatchObject({ state: "off", problem });
    expect(openEars()).toBe(0);
  });

  it("does not wait for an answer to something that didn't arrive", async () => {
    arrives = false;
    await ask("Is Jellyfin running?");
    expect(now().waits).toBe(false);
  });

  it("doesn't send a malformed recognition result and can listen again", async () => {
    world.malformed = true;
    await ask("Check my backup.");
    expect(now()).toMatchObject({ state: "off", problem: expect.stringContaining("Speech recognition failed.") });
    expect(sent).toEqual([]);
    world.malformed = false;
    await ask("Check my photos.");
    expect(sent).toEqual(["Check my photos."]);
    expect(now().problem).toBe("");
  });
});

describe("the assistant has the word", () => {
  it("says each sentence of the answer to what was said as soon as it is written", async () => {
    await ask("Is Jellyfin running?");
    writes("new", "Yes, it is. It");
    expect(world.mouth.said).toEqual(["Yes, it is."]);
    world.mouth.begins();
    expect(now().state).toBe("speaking");
    writes("new", "Yes, it is. It never stopped. Shall I");
    writes("new", "Yes, it is. It never stopped. Shall I", { steps: 1 });
    expect(world.mouth.said).toEqual(["Yes, it is.", "It never stopped.", "Shall I."]);
    writes("new", "Yes, it is. It never stopped. Shall I", { steps: 1, finished: true });
    world.mouth.ends();
    await quiet(2_000);
    expect(now()).toMatchObject({ state: "off", waits: false });
    expect(openEars()).toBe(0);
  });

  it("also says an answer that was written while nobody could see it", async () => {
    await ask("Is Jellyfin running?");
    writes("new", "Yes, it is.", { finished: true });
    expect(world.mouth.said).toEqual(["Yes, it is."]);
  });

  it("only writes the answer to what was typed, unless the owner wants all of them", () => {
    writes("typed", "Yes, it is. ");
    expect(world.mouth.said).toEqual([]);
    writes("more", "Yes, it is. ", { speak: "always" });
    expect(world.mouth.said).toEqual(["Yes, it is."]);
    voice.enter("two");
    writes("theirs", "This was here before.", { finished: true, speak: "always" });
    expect(world.mouth.said).toEqual(["Yes, it is."]);
  });

  it("never speaks if the owner doesn't want it to", async () => {
    await ask("Is Jellyfin running?");
    writes("new", "Yes, it is.", { finished: true, speak: "never" });
    expect(world.mouth.said).toEqual([]);
    expect(now().waits).toBe(false);
  });

  it("says the right answer when the question had to wait for the one before", async () => {
    writes("first", "I am still ");
    await ask("Is Jellyfin running?");
    writes("first", "I am still busy. Done.", { finished: true });
    expect(world.mouth.said).toEqual([]);
    writes("second", "Yes, it is. ");
    expect(world.mouth.said).toEqual(["Yes, it is."]);
  });

  it("is quiet when another conversation is opened", async () => {
    await ask("Is Jellyfin running?");
    voice.enter("two");
    writes("theirs", "Something else.", { finished: true });
    expect(world.mouth.said).toEqual([]);
  });

  it("reads something out after a click, with the microphone closed", async () => {
    voice.say("It is **fine**. All of it.");
    expect(world.mouth.said).toEqual(["It is fine.", "All of it."]);
    world.mouth.begins();
    await quiet(200);
    expect(openEars()).toBe(0);
  });
});

describe("somebody talks while it speaks", () => {
  const speaking = async (text = "Your photo library is back online, and all of your pictures are safe. ") => {
    await ask("How are my photos?");
    writes("new", text);
    world.mouth.begins();
    await quiet(600);
  };

  /** Its own voice in the microphone: as long as it can be heard at all. */
  const itself = async (text: string, loud: number) => {
    for (const word of text.split(" ")) {
      const number = world.words.push(word) - 1;
      for (let i = 0; i < 10; i++) await hears(world.mouth.volume ? number : 0, world.mouth.volume ? loud * world.mouth.volume : 0.001, 40);
    }
  };

  it("aborts recognition of an interruption when the owner clicks and starts a fresh turn", async () => {
    await speaking();
    world.takes = 2_000;
    await person("I meant");
    const pending = world.lastRecognition!;
    expect(pending.aborted).toBe(false);
    await click();
    expect(pending.aborted).toBe(true);
    world.takes = 120;
    await quiet(200);
    await person("The films.");
    await quiet(2_000);
    expect(sent).toEqual(["How are my photos?", "The films."]);
    expect(now().problem).toBe("");
  });

  it("resumes the answer once when checking an interruption fails", async () => {
    await speaking();
    const calls = world.sent.length;
    world.problem.server = "Speech recognition failed.";
    await person("Tell me something new.");
    await quiet(800);
    expect(world.sent.length).toBe(calls + 1);
    expect(world.mouth).toMatchObject({ busy: true, volume: 1 });
    expect(now().problem).toBe("Speech recognition failed.");
    expect(sent).toEqual(["How are my photos?"]);
  });

  it("gets quieter almost at once, is silent before half a second is over, and takes down every word", async () => {
    await speaking();
    expect(openEars()).toBe(1);
    await hears(world.words.push("No,") - 1, 0.08, 160);
    expect(world.mouth.volume).toBe(0.2);
    await hears(world.words.length - 1, 0.08, 240);
    expect(world.mouth.volume).toBe(0);
    await person("I meant the films.");
    expect(world.mouth.busy).toBe(false);
    await quiet(1_200);
    expect(sent).toEqual(["How are my photos?", "No, I meant the films."]);
    writes("new", "Your photo library is back online, and all of your pictures are safe. And one more thing. ");
    expect(world.mouth.said).toHaveLength(1);
  });

  it("goes on when it only heard itself, or a noise", async () => {
    await speaking();
    await itself("library is back online", 0.03);
    await quiet(600);
    expect(world.mouth).toMatchObject({ busy: true, volume: 1 });
    await hears(0, 0.2, 400);
    expect(world.mouth.volume).toBe(0);
    await quiet(800);
    expect(world.mouth).toMatchObject({ busy: true, volume: 1 });
    expect(sent).toHaveLength(1);
  });

  it("knows a person by going on when it stops, also when they use its own words", async () => {
    await speaking();
    await person("Photo library is back online, and all of your pictures?");
    await quiet(1_200);
    expect(sent.at(-1)).toBe("Photo library is back online, and all of your pictures?");
  });

  it("loses nothing where understanding takes seconds", async () => {
    await speaking();
    world.takes = 5_000;
    await person("No, I meant the films of last summer that we made at the lake.");
    await quiet(14_000);
    expect(sent.at(-1)).toBe("No, I meant the films of last summer that we made at the lake.");
  });

  it("never takes its own voice for theirs, however long understanding takes", async () => {
    await speaking();
    world.takes = 3_000;
    await hears(world.words.push("No.") - 1, 0.08, 240);
    await quiet(200);
    await itself("and all of your pictures are safe", 0.03);
    await quiet(9_000);
    expect(sent.at(-1)).toBe("No.");
  });

  it("never takes its own voice for theirs where the sound comes late", async () => {
    await speaking();
    const own = world.words.push("library is back") - 1;
    while (world.mouth.volume) await hears(own, 0.03, 40);
    await vi.advanceTimersByTimeAsync(1_000);
    await quiet(1_000);
    expect(world.mouth).toMatchObject({ busy: true, volume: 1 });
    expect(sent).toHaveLength(1);
  });

  it("gets used to a noise that goes on without a word", async () => {
    await speaking();
    let silent = 0;
    for (let i = 0; i < 200; i++) { await hears(0, 0.05, 40); if (!world.mouth.volume) silent += 40; }
    expect(world.mouth).toMatchObject({ busy: true, volume: 1 });
    expect(silent).toBeGreaterThan(1_000);
    expect(silent).toBeLessThan(3_500);
  });

  it("hears a single short word that calls it, and doesn't mind any other", async () => {
    await speaking();
    await hears(world.words.push("Hm.") - 1, 0.08, 240);
    await quiet(600);
    expect(world.mouth).toMatchObject({ busy: true, volume: 1 });
    await hears(world.words.push("Stop.") - 1, 0.08, 240);
    await quiet(320);
    expect(world.mouth.busy).toBe(false);
  });

  it("stops at the word stop, together with an answer that is still being written", async () => {
    await speaking();
    await person("Friday, stop.");
    await quiet(1_200);
    expect(world.mouth.busy).toBe(false);
    expect(stopped).toBe(1);
    expect(sent).toHaveLength(1);
    expect(openEars()).toBe(0);
  });

  it("hears who begins in its last words", async () => {
    await speaking();
    writes("new", "Your photo library is back online, and all of your pictures are safe. ", { finished: true });
    await hears(world.words.push("And") - 1, 0.08, 200);
    world.mouth.ends();
    await person("the films?");
    await quiet(1_200);
    expect(sent.at(-1)).toBe("And the films?");
  });

  it("keeps the microphone open from one sentence to the next, but not while it only works", async () => {
    await speaking();
    world.mouth.ends();
    await quiet(1_000);
    writes("new", "Your photo library is back online, and all of your pictures are safe. Now the films. ");
    await quiet(1_000);
    expect(world.ears).toHaveLength(2);
    expect(openEars()).toBe(1);
    world.mouth.ends();
    await quiet(2_000);
    expect(openEars()).toBe(0);
  });

  it("opens no microphone where the browser would ask again", async () => {
    world.allowed = "prompt";
    await speaking();
    expect(openEars()).toBe(0);
  });

  it("is quiet at once after a click, and listens", async () => {
    await speaking();
    voice.press();
    expect(world.mouth.busy).toBe(false);
    expect(now().state).toBe("opening");
  });
});

describe("back and forth, hands-free", () => {
  it("keeps a follow-up that starts between the last sound and the final text update", async () => {
    voice.setHandsFree(true);
    await quiet(200);
    await person("Check my photos.");
    await quiet(1_200);
    writes("new", "Done. ");
    world.mouth.begins();
    await quiet(200);
    world.mouth.ends();
    await person("And");
    writes("new", "Done. ", { finished: true });
    await person("my films?");
    await quiet(1_200);
    expect(sent).toEqual(["Check my photos.", "And my films?"]);
  });

  it("returns to listening after synthesis fails and retries only audio via Read aloud", async () => {
    voice.setHandsFree(true);
    await quiet(200);
    await person("Check the backup.");
    await quiet(1_200);
    writes("new", "It finished. ");
    world.mouth.ends("Speech synthesis failed. Choose Read aloud.");
    writes("new", "It finished. Everything is safe.", { finished: true });
    await quiet(400);
    expect(world.mouth.said).toEqual(["It finished."]);
    expect(now()).toMatchObject({ state: "listening", handsFree: true, waits: false, problem: expect.stringContaining("Read aloud") });
    voice.say("It finished. Everything is safe.");
    world.mouth.begins();
    world.mouth.ends();
    await quiet(400);
    expect(now()).toMatchObject({ state: "listening", handsFree: true, problem: "" });
    expect(sent).toEqual(["Check the backup."]);
    await person("When?");
    await quiet(1_200);
    expect(sent).toEqual(["Check the backup.", "When?"]);
  });

  it("notices when the mic used for interruptions is lost during a follow-up", async () => {
    voice.setHandsFree(true);
    await person("Hello.");
    await quiet(1_200);
    writes("new", "Hello.", { finished: true });
    world.mouth.begins();
    await quiet(200);
    world.mouth.ends();
    expect(now().state).toBe("listening");
    world.ears.at(-1)!.lost("Microphone unplugged.");
    expect(now()).toMatchObject({ state: "off", handsFree: false, problem: "Microphone unplugged." });
    expect(openEars()).toBe(0);
  });

  it("keeps only timing and stage names in a local turn trace", async () => {
    const mark = vi.spyOn(performance, "mark");
    try {
      voice.setHandsFree(true);
      await quiet(200);
      await person("Private words.");
      await quiet(1_200);
      writes("secret", "Private answer.", { finished: true });
      world.mouth.begins();
      await quiet(200);
      world.mouth.ends();
      const names = mark.mock.calls.map(([name]) => name);
      expect(names.map((name) => name.split(".").at(-1))).toEqual([
        "turn-ended", "speech-end-estimate", "final-transcript", "first-text", "synthesis-request",
        "audio-scheduled", "output-estimate", "listening-again",
      ]);
      expect(new Set(names.map((name) => name.split(".")[2])).size).toBe(1);
      expect(JSON.stringify(mark.mock.calls)).not.toMatch(/private|secret/i);
      const [ended, speech] = mark.mock.calls.map(([, options]) => options!.startTime!);
      expect(ended - speech).toBe(800);
    } finally { mark.mockRestore(); }
  });

  it("listens again after each answer, until nobody says anything", async () => {
    voice.setHandsFree(true);
    await quiet(200);
    await person("Is Jellyfin running?");
    await quiet(1_200);
    writes("new", "Yes, it is.", { finished: true });
    world.mouth.begins();
    await quiet(400);
    world.mouth.ends();
    await quiet(400);
    expect(now()).toMatchObject({ state: "listening", handsFree: true });
    await person("And Immich?");
    await quiet(1_200);
    expect(sent).toEqual(["Is Jellyfin running?", "And Immich?"]);
    writes("third", "That as well.", { finished: true });
    world.mouth.ends();
    await quiet(10_500);
    expect(now()).toMatchObject({ state: "off", handsFree: false, hint: "" });
    expect(openEars()).toBe(0);
  });

  it("listens on after it was told to be quiet, and ends when it is told so then", async () => {
    voice.setHandsFree(true);
    await person("Tell me everything about it.");
    await quiet(1_200);
    writes("new", "There is a lot to say about this. ");
    world.mouth.begins();
    await quiet(600);
    await person("Wait.");
    await quiet(1_200);
    expect(now()).toMatchObject({ state: "listening", handsFree: true });
    await person("Stop.");
    await quiet(1_200);
    expect(now()).toMatchObject({ state: "off", handsFree: false });
    expect(sent).toHaveLength(1);
  });
});

describe("an OK", () => {
  it("is never given by voice: it says where to click", async () => {
    await ask("Delete the old shop.");
    writes("new", "I can do that. ", { steps: 1 });
    voice.ask("Delete the app old-shop");
    expect(world.mouth.said).toEqual(["I can do that.", "I need your OK for this: Delete the app old-shop. It's on your screen."]);
    world.mouth.begins();
    world.mouth.ends();
    await quiet(2_000);
    await ask("Yes, do it.");
    expect(sent).toEqual(["Delete the old shop."]);
    expect(now().hint).toContain("only by a click");
    expect(world.mouth.said.at(-1)).toContain("only by a click");
    await ask("What will be gone then?");
    expect(sent.at(-1)).toBe("What will be gone then?");
  });
});
