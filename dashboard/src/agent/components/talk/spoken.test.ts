import { describe, expect, it } from "vitest";
import { nextSentences, toSpeech } from "./spoken";

describe("from what is written to what is said", () => {
  it.each([
    ["**Jellyfin** is running at [its page](http://localhost:8096).", "Jellyfin is running at its page."],
    ["Open http://localhost:3001/services?a=1. Then sign in.", "Open the link on your screen. Then sign in."],
    ["It uses 3.2 GB of 16GB ✅", "It uses 3.2 gigabytes of 16 gigabytes."],
    ["From 1 GB to 1.1 GB in 11 s, or 1 min, since the 1990s", "From 1 gigabyte to 1.1 gigabytes in 11 seconds, or 1 minute, since the 1990s."],
    ["Every 24h, e.g. at night, i.e. when you sleep.", "Every 24 hours, for example at night, that is when you sleep."],
    ["- First thing\n- Second thing", "First thing. Second thing."],
    ["The server is 192.168.1.20:8080.", "The server is 192 dot 168 dot 1 dot 20, port 8080."],
    ["Run `docker ps` and look at my_file_name.txt", "Run the command on your screen and look at my_file_name.txt."],
    ["Version v0.3.0 is in `/data/photos`, see `http://localhost:3001`; app `jellyfin`.", "version 0.3.0 is in photos, see the link on your screen; app jellyfin."],
    ["n8n → Paperless-ngx", "n eight n to Paperless."],
  ])("%j", (written, said) => { expect(toSpeech(written)).toBe(said); });

  it.each(["```sh\ndocker ps\n```", "| a | b |\n|---|---|\n| 1 | 2 |", "🎉", "---"])("leaves %j on the screen", (written) => { expect(toSpeech(written)).toBe(""); });
});

describe("while an answer is being written", () => {
  it("hands out each sentence once, as soon as it is complete", () => {
    const answer = "Yes. Your photo library is back online. It ran out of memory, e.g. during the 3.2 GB import, so I gave it more room.\n\n```sh\necho one. two. three.\n```\nEvery picture is safe. Anything else?";
    const said: string[] = [];
    let used = 0;
    for (let length = 1; length <= answer.length; length += 3) {
      const next = nextSentences(answer.slice(0, length), used, false);
      said.push(...next.said);
      used = next.used;
    }
    said.push(...nextSentences(answer, used, true).said);
    expect(said).toEqual([
      "Yes.",
      "Your photo library is back online.",
      "It ran out of memory, for example during the 3.2 gigabytes import, so I gave it more room.",
      "Every picture is safe.",
      "Anything else?",
    ]);
  });

  it("waits with a sentence that may go on, unless the text is complete", () => {
    expect(nextSentences("Let me have a look.", 0, false).said).toEqual([]);
    expect(nextSentences("Let me have a look.", 0, true)).toEqual({ said: ["Let me have a look."], used: 19 });
    expect(nextSentences("Let me have a look.\n\nIt runs.", 19, true).said).toEqual(["It runs."]);
  });

  it("does not stop after a.m.", () => { expect(nextSentences("It stopped at 3 a.m. today. ", 0, false).said).toEqual(["It stopped at 3 a.m. today."]); });
  it("does not take the number of a list for a sentence", () => { expect(nextSentences("1. Open the app\n2. Sign in\n", 0, true).said).toEqual(["Open the app.", "Sign in."]); });
});
