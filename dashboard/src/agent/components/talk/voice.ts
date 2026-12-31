/** A conversation by voice: who has the word, the person or the assistant. */
import { problemText } from "@/agent/components/shell/api";
import { openEar, PIECE_MS, type Ear, type Sound } from "./ear";
import { Mouth, pause } from "./mouth";
import { nextSentences } from "./spoken";
import { Interruption, isDecision, isForIt, Turn, wantsQuiet } from "./turn";
import { voiceCall, voiceProblem } from "./voice-call";

/** Shorter than this, the button was clicked and not held. */
const HELD_MS = 400;
/** People let go while they say the last syllable. */
const TAIL_MS = 200;
/** In the first pause after this much talk the words so far are final: looking at all of it each time would take longer and longer. */
const PART_MS = 5_000;
/** A word began a little before it was loud enough to notice. More would only be its own voice: with 300, one word in four was wrong. */
const BEFORE_MS = 120;
const KEPT_MS = 4_000;
/** So long after it stopped speaking its own voice is gone from the room, also with a wireless loudspeaker. */
const GONE_MS = 400;
/** A noise without a word for this long isn't a person. */
const NOISE_MS = 2_500;
/** Between two sentences the microphone stays open for this long, so that it doesn't blink. */
const GAP_MS = 1_500;
const GIVES_UP_MS = 30_000;

const NOBODY = "I didn't hear anything. Check that the microphone is switched on, and that your browser uses the right one.";
const ONLY_A_CLICK = "I take an OK only by a click, so that nobody else can give it. It's on your screen.";

/** Local User Timing entries for the last eight turns. No content or conversation IDs. */
let turnNumber = 0;
const turnMarks: string[][] = [];
type Stage = "speech-end-estimate" | "turn-ended" | "final-transcript" | "first-text" | "synthesis-request"
  | "audio-scheduled" | "output-estimate" | "listening-again" | "interrupted" | "recognition-failed" | "synthesis-failed" | "playback-failed";
function timeTurn() {
  const number = ++turnNumber, names: string[] = [];
  turnMarks.push(names);
  if (turnMarks.length > 8) for (const name of turnMarks.shift()!) performance.clearMarks(name);
  return (stage: Stage, at = performance.now()) => {
    const name = `switchyard.voice.${number}.${stage}`;
    if (!performance.mark || !turnMarks.includes(names) || names.includes(name)) return;
    names.push(name);
    performance.mark(name, { startTime: Math.max(0, at) });
  };
}

export interface VoiceView {
  /** "opening": the microphone isn't there yet. "understanding": the person is done, and it finds out what was said. */
  state: "off" | "opening" | "listening" | "understanding" | "speaking";
  /** It listens until the button is let go. */
  held: boolean;
  /** Listens again after each answer, until it is switched off or nobody says anything. */
  handsFree: boolean;
  /** Something was said, and its answer wasn't heard to the end yet. */
  waits: boolean;
  /** What was said so far. */
  heard: string;
  /** What was said last, once it is certain. */
  said: string;
  /** The microphone takes its time: probably the browser is asking the person. */
  asks: boolean;
  hint: string;
  problem: string;
}
export const SILENT: VoiceView = { state: "off", held: false, handsFree: false, waits: false, heard: "", said: "", asks: false, hint: "", problem: "" };

type Speak = "always" | "spoken" | "never";

interface Page {
  /** What the person calls the assistant. */
  name(): string;
  /** The person said this. False: it didn't arrive. */
  heard(text: string): Promise<boolean>;
  /** The person said "stop". */
  stop(): void;
}

/** What the person is saying. */
interface Talk {
  clock: Turn;
  sound: Sound[];
  /** Words that are final, and those that the next look can still change. */
  settled: string;
  words: string;
  looking: Promise<void> | null;
  over: AbortController;
  loudest: number;
  /** They clicked, or they took the word while it was speaking. Otherwise it is only their turn. */
  by: "click" | "interruption" | null;
}

/** An answer, while it is written. */
interface Answer {
  id: string;
  /** How much of it was handed out to be said, and how many things it had done by then. */
  used: number;
  steps: number;
  open: boolean;
  aloud: boolean;
  /** To something that was said, not typed. */
  reply: boolean;
}
/** While it speaks: whether somebody talks to it. */
interface Guard { clock: Interruption; sound: Sound[]; looking: Promise<void> | null; over: AbortController }
const checking = (guard: Guard) => !guard.over.signal.aborted && (guard.clock.noticed || guard.looking !== null);
const NO_ANSWER: Answer = { id: "", used: 0, steps: 0, open: false, aloud: false, reply: false };

/** `quiet`: seconds since the last word. */
interface Heard { text: string; quiet: number }
async function understand(sound: readonly Sound[], over?: AbortSignal): Promise<Heard> {
  const patience = AbortSignal.timeout(GIVES_UP_MS);
  const answer = await voiceCall("hear", new Blob(sound.map(({ samples }) => samples)), over ? AbortSignal.any([over, patience]) : patience);
  const heard = await answer.json().catch(() => null);
  if (typeof heard?.text !== "string" || !Number.isFinite(heard.quiet) || heard.quiet < 0) throw voiceProblem("hear");
  return heard;
}
/** The browser doesn't ask again. Where nobody knows, it might. */
const isAllowed = async (): Promise<boolean> =>
  (await navigator.permissions?.query({ name: "microphone" as PermissionName }).catch(() => null))?.state === "granted";
const wordsOf = ({ settled, words }: Talk): string => [settled, words].filter(Boolean).join(" ");

export class Voice {
  private view = SILENT;
  private listeners = new Set<() => void>();
  private ear: Ear | null = null;
  /** Grows each time the microphone closes. One that opens later than that is not wanted any more. */
  private round = 0;
  private loud = 0;
  private talk: Talk | null = null;
  /** Since when the button or the key is held down. */
  private held: number | null = null;
  private guard: Guard | null = null;
  private mark: ReturnType<typeof timeTurn> | null = null;
  private answer = NO_ANSWER;
  private speak: Speak = "spoken";
  private conversation: string | null = null;
  /** What waits for an OK. */
  private question: string | null = null;
  private readonly mouth = new Mouth({
    soon: () => void this.watchOut(),
    requested: () => this.mark?.("synthesis-request"),
    begins: (delayMs = 0) => {
      this.mark?.("audio-scheduled");
      this.mark?.("output-estimate", performance.now() + delayMs);
      this.show({ state: "speaking" });
    },
    ends: (problem, failure) => {
      if (failure) this.mark?.(`${failure}-failed`);
      void this.wasSaid(problem);
    },
  });

  constructor(private readonly page: Page) {}

  subscribe = (tell: () => void) => { this.listeners.add(tell); return () => { this.listeners.delete(tell); }; };
  look = (): VoiceView => this.view;
  private show(part: Partial<VoiceView>): void {
    this.view = { ...this.view, ...part };
    for (const tell of this.listeners) tell();
  }

  /** How loud it is right now, 0 to 1. A quiet microphone moves the rails as much as a loud one. */
  level = (): number => {
    if (this.view.state === "speaking") return this.mouth.level();
    return this.talk && this.view.state === "listening" ? Math.min(1, this.loud / Math.max(0.02, this.talk.loudest * 0.8)) : 0;
  };

  // ---- the person ----

  /** The button or the key goes down. Held, it listens until it is let go. Clicked, until they are done, or click again. */
  press(): void {
    const { state } = this.view;
    if (state === "listening") return void this.done();
    if (state === "opening") return this.stop();
    if (state === "understanding") return;
    void this.listen("click");
    this.held = Date.now();
  }

  release(): void {
    if (this.held === null) return;
    const { talk } = this, long = Date.now() - this.held >= HELD_MS;
    this.held = null;
    this.mouth.unlock();                                            // for a finger, only letting go counts as touching the page
    if (!talk) return;
    talk.clock.held = false;
    this.show({ held: false });
    if (long) setTimeout(() => { if (talk === this.talk) void this.done(); }, TAIL_MS);
  }

  setHandsFree(on: boolean): void {
    if (!on) return this.stop();
    const { state } = this.view;
    if (state === "off" && !this.mouth.busy) void this.listen("click");
    this.show({ handsFree: true });
  }

  private async listen(by: Talk["by"]): Promise<void> {
    if (by && this.mouth.busy) this.mark?.("interrupted");
    this.forget();
    this.takeWord();
    this.show({ ...SILENT, state: "opening", handsFree: this.view.handsFree, problem: by ? "" : this.view.problem });
    if (by) this.mouth.unlock();
    void understand([]).catch(() => {});                            // it sleeps when nobody needs it
    const { round } = this;
    const asks = setTimeout(() => { if (round === this.round) this.show({ asks: true }); }, 1_000);
    try {
      await this.open((sound) => this.take(this.talk ??= this.begin(by), sound), (problem) => this.fail(problem));
    } catch (error) {
      if (round === this.round) this.fail(problemText(error));
    } finally {
      clearTimeout(asks);
    }
  }

  private begin(by: Talk["by"]): Talk {
    const held = this.held !== null;
    if (!by) this.mark?.("listening-again");
    this.mark = timeTurn();
    this.show({ state: "listening", held, asks: false, heard: "" });
    return { by, clock: new Turn(held), sound: [], settled: "", words: "", looking: null, over: new AbortController(), loudest: 0 };
  }

  /** Who takes the word doesn't want to hear the rest of the last answer. */
  private takeWord(): void { this.answer = { ...this.answer, aloud: false, reply: false }; }

  private put(talk: Talk, sounds: Sound[]): ReturnType<Turn["hears"]> {
    let next: ReturnType<Turn["hears"]> = null;
    for (const sound of sounds) {
      talk.sound.push(sound);
      talk.loudest = Math.max(talk.loudest, sound.loud);
      next = talk.clock.hears(sound.loud, PIECE_MS);
    }
    return next;
  }

  private take(talk: Talk, ...sounds: Sound[]): void {
    const next = this.put(talk, sounds);
    if (next === "look") void this.find(talk);
    else if (next === "done") void this.done();
    else if (next === "nobody") this.nobody(talk);
  }

  /** Finds out what was said so far. */
  private find(talk: Talk): Promise<void> {
    talk.clock.looks();
    const pieces = talk.sound.length;
    return (talk.looking = understand(talk.sound, talk.over.signal).then((heard) => {
      talk.looking = null;
      if (talk === this.talk) this.found(talk, heard, pieces);
    }).catch((error) => {
      if (talk !== this.talk) return;
      this.mark?.("recognition-failed");
      this.fail(problemText(error));
    }));
  }

  private found(talk: Talk, { text, quiet }: Heard, pieces: number): void {
    talk.clock.saw(text, quiet);
    if (text) talk.words = text;
    const rest = !talk.words ? 1_000 : quiet >= 0.2 && pieces * PIECE_MS >= PART_MS ? quiet * 1_000 - 100 : null;
    if (rest !== null) {
      talk.settled = wordsOf(talk);
      talk.words = "";
      talk.sound.splice(0, Math.max(0, pieces - Math.ceil(rest / PIECE_MS)));
    }
    this.show({ heard: wordsOf(talk), ...(text ? { problem: "" } : {}) });
  }

  /** That was all. */
  async done(): Promise<void> {
    const { talk } = this;
    if (!talk || this.view.state !== "listening") return;
    const ended = performance.now();
    this.mark?.("turn-ended", ended);
    this.closeEar();
    this.show({ state: "understanding", held: false });
    await talk.looking;
    if (talk === this.talk && !talk.clock.known) await this.find(talk);
    if (talk !== this.talk) return;
    const text = wordsOf(talk);
    if (!text) return this.nobody(talk);
    this.mark?.("speech-end-estimate", ended - talk.clock.trailingQuiet);
    this.mark?.("final-transcript");
    this.talk = null;
    this.show({ state: "off", heard: "" });
    if (wantsQuiet(text, this.page.name())) {
      this.page.stop();
      // Hands-free, who only wanted it to be quiet still has the word.
      if (talk.by === "interruption" && this.view.handsFree) void this.listen(null); else this.stop();
    } else if (this.question && isDecision(text, this.page.name())) {
      this.show({ hint: ONLY_A_CLICK });
      if (this.speak !== "never") this.mouth.say([ONLY_A_CLICK]);
    } else {
      this.show({ waits: true, said: text });
      const { round } = this;
      if (!(await this.page.heard(text)) && round === this.round) this.stop();
    }
  }

  private nobody(talk: Talk): void {
    this.stop();
    if (talk.by === "click") this.show({ hint: NOBODY });
  }

  // ---- the assistant ----

  /** Another conversation was opened: what belongs to the last one is over. */
  enter(conversation: string | null): void {
    const before = this.conversation;
    this.conversation = conversation;
    if (!before || before === conversation) return;
    this.stop();
    this.answer = NO_ANSWER;
  }

  /**
   * Follows the last answer of the conversation while it is written, and says each sentence as soon as it is complete.
   * `steps`: how many things it did so far. When it begins one, what it said before is complete.
   */
  follow(id: string, content: string, { steps, finished, speak }: { steps: number; finished: boolean; speak: Speak }): void {
    this.speak = speak;
    if (this.answer.id !== id) {
      // One that is finished already was there before, unless somebody waits for it.
      const reply = this.view.waits;
      const aloud = reply ? speak !== "never" : speak === "always" && !finished && !document.hidden && navigator.userActivation?.hasBeenActive !== false;
      this.answer = { id, used: 0, steps: 0, open: reply || !finished, aloud, reply };
      if (!reply && aloud) this.mark = timeTurn();
      if (aloud) void understand([]).catch(() => {});
    }
    if (!this.answer.open) return;
    if (this.answer.reply && content.trim()) this.mark?.("first-text");
    const { said, used } = nextSentences(content, this.answer.used, finished || steps > this.answer.steps);
    this.answer = { ...this.answer, used, steps, open: !finished };
    if (this.answer.aloud) this.mouth.say(said);
    if (finished) this.next();
  }

  /** Something waits for an OK. Nobody can give it by voice, because a television could. So it says where to look. */
  ask(question: string | null): void {
    const isNew = question !== null && question !== this.question;
    this.question = question;
    if (!question && this.view.hint === ONLY_A_CLICK) this.show({ hint: "" });
    if (isNew && this.answer.aloud) this.mouth.say([`I need your OK for this: ${question.replace(/[.?!]$/, "")}. It's on your screen.`]);
  }

  /** Reads something out because somebody clicked on it. */
  say(text: string): void {
    this.forget();
    this.takeWord();
    this.mark = timeTurn();
    this.show({ ...SILENT, handsFree: this.view.handsFree });
    this.mouth.say(nextSentences(text, 0, true).said);
  }

  /** It is about to speak. Who talked to it can also interrupt it by talking. */
  private async watchOut(): Promise<void> {
    if (!this.answer.reply || this.guard) return;
    const { round } = this;
    if (!this.view.handsFree && !(await isAllowed())) return;
    if (round !== this.round || this.guard || !this.mouth.busy) return;
    const guard: Guard = (this.guard = { clock: new Interruption(), sound: [], looking: null, over: new AbortController() });
    await this.open((sound) => this.overhear(guard, sound), (problem) => {
      if (this.talk) return this.fail(problem);                    // the same mic now listens for a follow-up
      guard.over.abort();
      this.mouth.soften(1);
      this.ear?.close();
      this.ear = null;
    }).catch(() => {});                                           // then only a click stops it
  }

  private overhear(guard: Guard, sound: Sound): void {
    if (this.talk) return this.take(this.talk, sound);
    if (guard !== this.guard || guard.over.signal.aborted) return;
    guard.sound.push(sound);
    const next = guard.clock.hears(sound.loud, PIECE_MS);
    if (guard.looking) return;
    if (guard.sound.length * PIECE_MS > KEPT_MS) guard.sound.shift();
    if (next === "soften") this.mouth.soften(0.2);
    else if (next === "look") void this.whoIsIt(guard);
  }

  /** It is silent while it finds out: it doesn't talk over anybody, and what goes on then isn't its own voice. */
  private whoIsIt(guard: Guard): Promise<void> {
    return (guard.looking ??= (async () => {
      const { length } = guard.sound, from = Math.max(0, length - Math.ceil((guard.clock.age + BEFORE_MS) / PIECE_MS));
      this.mouth.soften(0);
      if (guard.clock.goesOn) await pause(GONE_MS);
      let sound: Sound[], heard: Heard, goesOn: boolean;
      do {
        if (guard !== this.guard || guard.over.signal.aborted) return;
        // On a busy computer the sound comes late, and is still its own voice.
        goesOn = guard.clock.goesOn && (guard.sound.length - length) * PIECE_MS > GONE_MS * 0.7;
        sound = guard.sound.slice(from);
        try {
          heard = await understand(sound, guard.over.signal);
        } catch (error) {
          if (guard !== this.guard || guard.over.signal.aborted) return;
          // A service failure isn't silence. Let the reply finish without retrying the same sound.
          guard.over.abort();
          this.mark?.("recognition-failed");
          this.show({ problem: problemText(error) });
          return this.mouth.soften(1);
        }
        if (!heard.text && guard.clock.goesOn && sound.length === guard.sound.length - from) {
          await pause(PIECE_MS);
          if (sound.length === guard.sound.length - from) break;
        }
      } while (!heard.text && guard.clock.goesOn && sound.length * PIECE_MS < NOISE_MS);
      if (guard !== this.guard || guard.over.signal.aborted) return;
      guard.looking = null;
      const { text } = heard;
      if (goesOn ? !text : !isForIt(text, this.mouth.lately(), this.page.name())) {
        guard.clock.wasNobody(goesOn || text.includes(" "));
        return this.mouth.soften(1);
      }
      // They have the word, from the beginning of what they said.
      this.guard = null;
      this.mark?.("interrupted");
      this.takeWord();
      this.mouth.hush();
      const talk = (this.talk = this.begin("interruption"));
      this.put(talk, sound);
      talk.clock.looks();
      this.found(talk, heard, sound.length);
      this.take(talk, ...guard.sound.slice(from + sound.length));
    })());
  }

  private async wasSaid(problem: string | null): Promise<void> {
    if (problem) {
      // Keep the written answer. Skip its remaining speech and listen again when the answer is complete.
      this.answer = { ...this.answer, aloud: false };
      this.show({ problem });
    }
    const { guard } = this;
    const wentOn = () => guard !== this.guard || this.mouth.busy;
    if (guard && checking(guard)) {
      // Somebody began to talk in its last words.
      await this.whoIsIt(guard);
      if (wentOn()) return;
    }
    this.show({ state: "off" });
    this.next();
    if (guard && this.answer.open) {
      await pause(GAP_MS);
      if (!wentOn() && checking(guard)) await this.whoIsIt(guard);
    }
    if (guard && !wentOn()) this.closeEar();
  }

  /** The answer was heard to the end. Hands-free, the person has the word again. */
  private next(): void {
    const { state, waits, handsFree } = this.view;
    if (this.answer.open || this.mouth.busy || state !== "off") return;
    if (waits && !this.answer.reply) return;                        // that was the answer before
    this.show({ waits: false });
    if (!handsFree) return;
    if (!this.ear) return void this.listen(null);
    // The final text update may arrive after playback, in the middle of an interruption.
    const { guard } = this;
    if (guard && checking(guard)) {
      void this.whoIsIt(guard).then(() => { if (guard === this.guard) this.next(); });
      return;
    }
    this.guard = null;
    this.takeWord();
    this.talk = this.begin(null);
  }

  // ---- both ----

  private async open(hears: (sound: Sound) => void, lost: (problem: string) => void): Promise<void> {
    const { round } = this;
    const ear = await openEar((sound) => { if (round === this.round) { this.loud = sound.loud; hears(sound); } }, (problem) => { if (round === this.round) lost(problem); });
    if (round === this.round) this.ear = ear; else ear.close();
  }

  private closeEar(): void {
    this.round++;
    this.guard?.over.abort();
    this.guard = null;
    this.ear?.close();
    this.ear = null;
  }

  private forget(): void {
    this.closeEar();
    this.talk?.over.abort();
    this.talk = null;
    this.mouth.hush();
  }

  /** Forget what was heard, be quiet, and end the conversation by voice. */
  stop(): void {
    this.forget();
    this.held = null;
    this.answer = { ...this.answer, aloud: false };
    this.show(SILENT);
  }

  private fail(problem: string): void {
    this.stop();
    this.show({ problem });
  }
}
