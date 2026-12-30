/** When somebody has finished talking, and when somebody interrupts. It only knows how loud it is and what was understood so far. */

/** The end of a word isn't loud any more. */
const FADES = 160;
/** Quiet for this long: look at once what was said. It may have been the end. */
const BREATH = 300;
/** After this much more talk the new words are shown. A slow computer takes longer to find them, and gets more time in between. */
const LIVE = 400;
/** Where one can't tell whether somebody talks, it looks this often. */
const SLOW = 1_000;
/** This long after the last word the person is done, or has only lost the thread: "Restart the …" */
const DONE = 800, THINKS = 1_800;
/** Words that ended this long after it was last loud: here one can't tell by the loudness whether somebody talks. */
const BLIND = 400;
/** Nobody says anything. */
const PATIENCE = 10_000;
const LONGEST = 300_000;
const GOES_ON = /\b(?:an?|the|my|your|our|their|his|and|or|but|because|of|for|with|to|from|if|than|could|would|should|does|called|named|um|uh)[.,?!…-]*$/i;

/** Louder than the room by far. The room itself changes: it is measured in the pauses, and slowly forgotten. */
class Room {
  private level = 1;
  isLoud(loud: number, ms: number, least: number): boolean {
    this.level = Math.min(this.level * (1 + ms / 10_000), Math.max(loud, 1e-5));
    return loud > Math.max(least, this.level * 3);
  }
}

/** From the first word to the last. All times are milliseconds of sound since it began. */
export class Turn {
  private readonly room = new Room();
  private now = 0;
  /** When it was loud for the last time. */
  private loud = -Infinity;
  /** What the last look took in, and the last one that came back. */
  private asked = 0;
  private seen = 0;
  private looking = false;
  /** How much was said since the last look. */
  private fresh = 0;
  private pace = LIVE;
  private words = "";
  /** When the last word ended. */
  private ended = 0;

  /** `held`: like a walkie-talkie, only letting go ends it. */
  constructor(public held = false) {}

  /** More sound. "look": find out what was said. "done": that was all. "nobody": nobody is talking. */
  hears(loud: number, ms: number): "look" | "done" | "nobody" | null {
    this.now += ms;
    if (this.room.isLoud(loud, ms, 0.0006)) {
      this.loud = this.now;
      this.fresh += ms;
    }
    if (this.now >= LONGEST) return "done";
    const isNew = (since: number) => this.loud + FADES > since;
    if (!this.held) {
      if (this.words) {
        const until = this.blind || isNew(this.seen) ? this.seen : this.now;
        if (until - this.ended >= (GOES_ON.test(this.words) ? THINKS : DONE)) return "done";
      } else if (this.now - this.loud >= SLOW ? this.now >= PATIENCE : this.now >= 2 * PATIENCE) return "nobody";
    }
    if (this.looking) return null;
    const since = this.now - this.asked, quiet = this.now - this.loud;
    if (isNew(this.asked) && quiet >= BREATH) return "look";
    // In the first moment of a pause it waits: soon it is known whether it is one.
    if (quiet === 0 && this.fresh >= this.pace) return "look";
    // Some microphones are so quiet, and some rooms so loud, that only looking helps.
    if (this.words && !this.blind) return null;
    return since >= (this.words && this.seen > this.ended ? BREATH : SLOW) ? "look" : null;
  }

  looks(): void {
    this.looking = true;
    this.asked = this.now;
    this.fresh = 0;
  }

  /** `quiet`: seconds between the last word and the end of what was looked at. */
  saw(text: string, quiet: number): void {
    this.looking = false;
    this.seen = this.asked;
    this.pace = Math.max(LIVE, 3 * (this.now - this.asked));
    if (!text) return;
    this.words = text;
    this.ended = this.seen - quiet * 1_000;
  }

  /** In a loud room, talking isn't much louder than the rest. Then only what was looked at counts. */
  private get blind(): boolean { return this.words !== "" && this.ended > this.loud + BLIND; }

  /** Everything that was said was looked at. */
  get known(): boolean { return this.words !== "" && !this.looking && !this.blind && this.loud + FADES <= this.seen; }

  /** Milliseconds of captured sound after the last word, as estimated by the recognizer. */
  get trailingQuiet(): number { return this.words ? Math.max(0, this.now - this.ended) : 0; }
}

/** It gets quieter after this much of somebody else's voice, and stops to find out what that was after a bit more. */
const NOTICED = 120, ENOUGH = 360;
/** What is louder than its own voice ever was needs less: only the loudest part of "Stop!" stands out then. */
const STANDS_OUT = 80;
/** As loud as somebody has to be in a quiet room. */
const AUDIBLE = 0.012;

/** Somebody talks while it speaks. Its own voice, which the microphone hears a little, must not count. */
export class Interruption {
  /** How long ago the noise began, in milliseconds. */
  age = 0;
  private readonly room = new Room();
  private least = AUDIBLE;
  /** Of the last noise. The answer to what it was can come when it is over. */
  private loudest = 0;
  private run = 0;
  private quiet = 0;
  /** That could be somebody, and nobody has looked yet. */
  noticed = false;
  /** Something can be heard right now. */
  get goesOn(): boolean { return this.quiet <= FADES; }

  /** "soften": that could be somebody. "look": find out who it is. */
  hears(loud: number, ms: number): "soften" | "look" | null {
    this.age += ms;
    if (this.room.isLoud(loud, ms, this.least)) {
      if (!this.run) this.age = this.loudest = 0;
      this.loudest = Math.max(this.loudest, loud);
      this.run += ms;
      this.quiet = 0;
    } else this.quiet += ms;
    if (this.noticed) {
      if (this.run < ENOUGH && this.goesOn) return null;
      this.again();
      return "look";
    }
    if (!this.goesOn) this.run = 0;
    if (this.run < (this.least > AUDIBLE ? STANDS_OUT : NOTICED)) return null;
    this.noticed = true;
    return "soften";
  }

  /** Those were no words of a person. From now on only what is louder counts. Unless it is `certain`, a person still is. */
  wasNobody(certain: boolean): void {
    this.least = Math.max(this.least, certain ? this.loudest * 1.3 : Math.min(0.04, this.loudest * 1.3));
    this.again();
  }

  private again(): void {
    this.run = 0;
    this.noticed = false;
  }
}

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * It heard itself: these are the letters that it is just saying, with four in ten misheard at most.
 * Of 242 pieces of its own voice this misses 9. By whole words it missed 52: "Back upwork."
 */
function isEcho(heard: string, saying: string): boolean {
  const own = wordsOf(saying).join(""), letters = wordsOf(heard).join("");
  // How many mistakes there are in what was heard, if it ends at each of its own letters.
  let row = Array<number>(own.length + 1).fill(0);
  for (const letter of letters) {
    const next = [row[0] + 1];
    for (let i = 0; i < own.length; i++) next.push(Math.min(row[i] + (own[i] === letter ? 0 : 1), row[i + 1] + 1, next[i] + 1));
    row = next;
  }
  return Math.min(...row) <= letters.length * 0.4;
}

/** One of these, and nothing else but a name and politeness. */
const only = (words: string) => {
  const all = new RegExp(`^(?=.*\\b(?:${words})\\b)(?:(?:${words}|oh|hey|please|now|alright|all right|well|thanks|thank you|ok|okay)\\b[\\s,.!?]*)+$`, "i");
  return (text: string, name = "") => all.test(text.toLowerCase().replaceAll(name.toLowerCase() || "\n", "").replace(/^[\s,.!?]+/, ""));
};
/** An order to be quiet. It is followed here and not sent to anybody. */
export const wantsQuiet = only("(?:no )?stop(?: it| that| talking| there)?|wait(?: a (?:moment|minute|second))?|hold on|(?:be )?quiet|silence|shut up|(?:that's )?enough|cancel(?: that| it)?|pause|never mind");
/** A yes or a no. */
export const isDecision = only("yes|yeah|yep|yup|sure|of course|go ahead|(?:just )?do (?:it|that)|go for it|ok|okay|i? ?allow (?:it|that)|approved?|confirm(?:ed)?|you (?:may|can)|no|nope|don't(?: do (?:it|that))?|do not(?: do (?:it|that))?|refused?|deny");
const calls = only("no|hey|hello|sorry");
/**
 * Somebody said this to it while it was `saying` something. More than one word is a person if it isn't its own voice.
 * A single one can be a cough or half a word of its own, unless it is one that calls.
 */
export function isForIt(heard: string, saying: string, name: string): boolean {
  const words = wordsOf(heard);
  if (wantsQuiet(heard, name) || calls(heard, name) || words.join(" ") === name.toLowerCase()) return true;
  return words.length > 1 && !isEcho(heard, saying);
}
