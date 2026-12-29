"use client";

import { api, ApiProblem } from "@/agent/components/shell/api";
import { sender } from "@/agent/components/shell/send-files";
import { PIECE } from "@/agent/lib/kits/catalogue";

/** Long enough for this computer to start again. */
const TRIES = 40;
const PAUSE_MS = 3000;
const SETBACKS = 5;

const pause = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, PAUSE_MS);
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/**
 * Brings a film here in pieces. Each answer says how much is there, and the next
 * piece begins at that place: so it goes on after a break, and on another day.
 */
export async function sendFilm(file: File, signal: AbortSignal, progress: (at: number) => void): Promise<void> {
  const send = async (at: number, piece: Blob) => {
    for (let tries = 1; ; tries++) {
      try {
        return await api<{ at: number; done: boolean }>(`/api/agent/kits/films/upload?${new URLSearchParams({ name: file.name, size: String(file.size), at: String(at) })}`, { body: piece, signal });
      } catch (error) {
        if (!(error instanceof ApiProblem && error.unanswered) || tries === TRIES) throw error;
        await pause(signal);
      }
    }
  };
  let there = await send(0, new Blob());
  for (let setbacks = 0; !there.done;) {
    progress(there.at);
    const { at } = there;
    there = await send(at, file.slice(at, at + PIECE));
    if (!there.done && there.at <= at && ++setbacks > SETBACKS) throw new ApiProblem("A part of it didn't arrive. Try again.");
  }
}

/** They go on while the owner looks at another page. */
export const filmsOnTheWay = sender(sendFilm);
