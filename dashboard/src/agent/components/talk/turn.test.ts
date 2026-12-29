import { describe, expect, it } from "vitest";
import { Interruption, isDecision, isForIt, Turn, wantsQuiet } from "./turn";

const PIECE = 40;
/** A word is not equally loud from beginning to end. */
const SYLLABLES = [0.9, 1, 0.8, 0.45, 0.2, 0.7, 1, 0.9, 0.5, 0.25];
type Word = [text: string, from: number, to: number];
interface Scene {
  words: Word[];
  /** How loud the person and the room are. */
  talk?: number | ((at: number) => number);
  room?: number | ((at: number) => number);
  held?: boolean;
  /** How long a look takes. */
  takes?: number;
  until?: number;
}
/** Words one after the other, two and a half in a second. */
const say = (text: string, from: number): Word[] => text.split(" ").map((word, i) => [word, from + i * 400, from + i * 400 + 360]);

/** Plays it to a turn and answers its looks as the recognizer does. How it ended, when, and with which words. */
function play({ words, talk = 0.08, room = 0.001, held, takes = 200, until = 25_000 }: Scene) {
  const turn = new Turn(held);
  const at = (level: number | ((at: number) => number), time: number) => (typeof level === "number" ? level : level(time));
  let now = 0, looks = 0, text = "";
  let answer: { due: number; of: number } | null = null;
  while (now < until) {
    now += PIECE;
    if (answer && now >= answer.due) {
      const { of } = answer, heard = words.filter(([, from]) => from + 200 <= of);
      answer = null;
      const said = heard.map(([word]) => word).join(" ");
      turn.saw(said, (of - Math.min(of, heard.at(-1)?.[2] ?? 0)) / 1000);
      text = said || text;
    }
    const talking = words.some(([, from, to]) => now > from && now <= to);
    const next = turn.hears(Math.max(at(room, now), talking ? at(talk, now) * SYLLABLES[(now / PIECE) % 10] : 0), PIECE);
    if (next === "look") { looks++; turn.looks(); answer = { due: now + takes, of: now }; }
    else if (next) return { how: next, after: now - (words.at(-1)?.[2] ?? 0), looks, text };
  }
  return { how: null, after: 0, looks, text };
}

describe("when somebody has finished talking", () => {
  const QUESTION = "Is my photo library running again?";
  it("is less than a second after the last word", () => {
    const { how, after, text } = play({ words: say(QUESTION, 1_000) });
    expect({ how, text }).toEqual({ how: "done", text: QUESTION });
    expect(after).toBeGreaterThanOrEqual(800);
    expect(after).toBeLessThan(900);
  });

  it("is a second later after half a sentence", () => {
    const { how, after } = play({ words: say("Please restart the.", 1_000) });
    expect(how).toBe("done");
    expect(after).toBeGreaterThanOrEqual(1_800);
    expect(after).toBeLessThan(2_100);
  });

  it("is not in a short pause", () => {
    expect(play({ words: [...say("Restart the photo app", 1_000), ...say("and the film app.", 3_200)] }).text).toBe("Restart the photo app and the film app.");
  });

  it.each([
    ["beside a fan that is almost as loud", { room: (at: number) => 0.03 + 0.01 * Math.sin(at) }],
    ["in a room where others make noise", { room: (at: number) => (at % 1_400 < 500 ? 0.06 : 0.01) }],
    ["with a microphone that is so quiet that nothing seems loud", { talk: 0.0004, room: 0.00002 }],
    ["when they talk from the first moment on", { words: say(QUESTION, 0) }],
    ["on a slow computer", { takes: 900 }],
  ] satisfies [string, Partial<Scene>][])("is found %s, and never in the middle of the sentence", (_, scene) => {
    const { how, after, text } = play({ words: say(QUESTION, 1_000), ...scene });
    expect({ how, text }).toEqual({ how: "done", text: QUESTION });
    expect(after).toBeLessThan(2_300);
  });

  it("is after ten seconds when there is only a noise", () => {
    expect(play({ words: [], room: (at) => (at > 1_000 && at < 1_300 ? 0.1 : 0.001) })).toMatchObject({ how: "nobody", after: 10_000 });
  });

  it("does not come for somebody who begins late", () => {
    expect(play({ words: say("Hello there.", 9_800) })).toMatchObject({ how: "done", text: "Hello there." });
  });

  it("is when the button is let go, while it is held", () => {
    const { how, looks } = play({ held: true, words: say("Hello there.", 1_000), until: 15_000 });
    expect(how).toBe(null);
    expect(looks).toBeLessThan(6);
  });

  it("shows the words while they are said, and gives a slow computer more time", () => {
    const words = say("one two three four five six seven eight nine ten", 1_000);
    const looks = (takes: number) => play({ words, takes, until: 5_000 }).looks;
    expect(looks(100)).toBeGreaterThanOrEqual(6);
    expect(looks(1_000)).toBeLessThanOrEqual(3);
  });

  it("knows whether something was said since the last look", () => {
    const turn = new Turn(true);
    for (let i = 0; i < 25; i++) turn.hears(0.001, PIECE);
    for (let i = 0; i < 10; i++) turn.hears(0.08, PIECE);
    turn.looks();
    turn.saw("Ye", 0);
    expect(turn.known).toBe(false);
    for (let i = 0; i < 5; i++) turn.hears(0.001, PIECE);
    turn.looks();
    turn.saw("Yes.", 0.2);
    expect(turn.known).toBe(true);
    turn.hears(0.08, PIECE);
    expect(turn.known).toBe(false);
  });
});

describe("somebody talks while it speaks", () => {
  const run = (one: Interruption, sound: [number, number][]) => {
    const events: [string, number][] = [];
    let now = 0;
    for (const [ms, loud] of sound) for (let done = 0; done < ms; done += PIECE) { now += PIECE; const next = one.hears(loud, PIECE); if (next) events.push([next, now]); }
    return events;
  };

  it("gets quieter almost at once, and finds out who it is", () => {
    expect(run(new Interruption(), [[1_000, 0.003], [400, 0.08]])).toEqual([["soften", 1_120], ["look", 1_360]]);
  });

  it("does not mind a click, and finds out about a single word as soon as it is over", () => {
    expect(run(new Interruption(), [[1_000, 0.003], [80, 0.2], [2_000, 0.003]])).toEqual([]);
    expect(run(new Interruption(), [[1_000, 0.003], [280, 0.08], [2_000, 0.003]])).toEqual([["soften", 1_120], ["look", 1_480]]);
  });

  it("gets used to its own voice in the microphone, and still hears somebody who is louder", () => {
    const one = new Interruption(), own: [number, number][] = [[1_000, 0.003], [600, 0.02], [400, 0.003]];
    expect(run(one, own).map(([what]) => what)).toContain("soften");
    one.wasNobody(true);
    expect(run(one, own)).toEqual([]);
    expect(run(one, [[400, 0.003], [400, 0.08]]).map(([what]) => what)).toEqual(["soften", "look"]);
  });

  it("hears a short word over its own voice, because it is louder", () => {
    const one = new Interruption();
    run(one, [[1_000, 0.003], [400, 0.023], [400, 0.003]]);
    one.wasNobody(false);
    expect(run(one, [[400, 0.003], [40, 0.067], [40, 0.04], [40, 0.02], [400, 0.003]]).map(([what]) => what)).toEqual(["soften", "look"]);
  });

  const LIBRARY = "Your photo library is back online, and all pictures are safe.", DISK = "The disk is half full, so there is no need to do anything right now.";
  it.each([
    ["is back online and", LIBRARY, false],
    ["Your photo library is back on line", LIBRARY, false],
    ["No whisk is half full so there is no need to do anything", DISK, false],
    ["library", LIBRARY, false],
    ["Every three things.", "Everything is fine. Three apps are running, and the last backup worked.", false],
    ["Jellyfish stopped.", "Jellyfin stopped because the memory was full.", false],
    ["Back upwork.", "Three apps are running, and the last backup worked.", false],
    ["Huh.", LIBRARY, false],
    ["", LIBRARY, false],
    ["Is no way.", DISK, true],
    ["Is the disk full?", DISK, true],
    ["No, the other one.", LIBRARY, true],
    ["And what about the backup?", LIBRARY, true],
    ["Stop.", LIBRARY, true],
    ["No.", DISK, true],
    ["Friday!", LIBRARY, true],
    ["Hey Friday.", LIBRARY, true],
  ])("%j while it says %j is for it: %s", (heard, saying, itIs) => { expect(isForIt(heard, saying, "Friday")).toBe(itIs); });
});

describe("words that are not for the assistant", () => {
  it.each(["Stop.", "stop", "Okay, stop.", "Stop talking, please.", "Wait a moment.", "Be quiet!", "That's enough.", "Hey Friday, stop.", "Friday, wait a second."])("%j only makes it quiet", (text) => { expect(wantsQuiet(text, "Friday")).toBe(true); });
  it.each(["Stop Jellyfin.", "Wait until it is done and tell me.", "Stop it after the backup.", "Is that enough?", "Friday.", "Thanks."])("%j is a message", (text) => { expect(wantsQuiet(text, "Friday")).toBe(false); });
  it.each(["Yes.", "Yes, please.", "Okay, do it.", "No.", "Go ahead", "Sure", "No, don't.", "Yes, do it.", "Yes, Friday, go ahead.", "I allow it."])("%j is only a yes or no", (text) => { expect(isDecision(text, "Friday")).toBe(true); });
  it.each(["Yes, but make a copy first.", "No, take the other one.", "Is it OK?", "Do it tomorrow."])("%j says more", (text) => { expect(isDecision(text)).toBe(false); });
});
