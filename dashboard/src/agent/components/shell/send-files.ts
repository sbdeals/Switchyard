"use client";

import { useSyncExternalStore } from "react";
import { problemText } from "./api";

/** A file on its way. */
export interface Sending<T> {
  id: number;
  file: File;
  state: "waiting" | "going" | "done" | "failed";
  /** How much of it is there, in bytes. */
  at: number;
  problem: string;
  /** What came of it. */
  result?: T;
}

export interface Sender<T> {
  add(files: readonly File[]): void;
  /** One that failed. */
  again(id: number): void;
  /** Takes them out of the list, and stops those that are on their way. */
  forget(...ids: number[]): void;
  subscribe(tell: () => void): () => void;
  now(): readonly Sending<T>[];
}

/** Sends files, one after the other. It goes on while the person looks at another page of Switchyard. */
export function sender<T>(send: (file: File, signal: AbortSignal, progress: (at: number) => void) => Promise<T>): Sender<T> {
  let files: readonly Sending<T>[] = [];
  let last = 0;
  let running = false;
  const told = new Set<() => void>();
  const stops = new Map<number, AbortController>();
  // Closing the page would end it, so the browser asks first.
  const stay = (event: BeforeUnloadEvent) => event.preventDefault();

  const become = (next: readonly Sending<T>[]) => {
    files = next;
    if (files.some(({ state }) => state === "waiting" || state === "going")) window.addEventListener("beforeunload", stay);
    else window.removeEventListener("beforeunload", stay);
    told.forEach((tell) => tell());
  };
  const change = (id: number, more: Partial<Sending<T>>) => become(files.map((one) => (one.id === id ? { ...one, ...more } : one)));

  const run = async () => {
    if (running) return;
    running = true;
    for (let next; (next = files.find(({ state }) => state === "waiting"));) {
      const { id, file } = next;
      const stop = new AbortController();
      stops.set(id, stop);
      change(id, { state: "going", problem: "" });
      try {
        const result = await send(file, stop.signal, (at) => change(id, { at }));
        change(id, { state: "done", at: file.size, result });
      } catch (error) {
        change(id, { state: "failed", problem: problemText(error) });
      }
      stops.delete(id);
    }
    running = false;
  };

  return {
    add(chosen) {
      become([...files, ...chosen.map((file) => ({ id: ++last, file, state: "waiting" as const, at: 0, problem: "" }))]);
      void run();
    },
    again(id) {
      change(id, { state: "waiting", problem: "" });
      void run();
    },
    forget(...ids) {
      become(files.filter(({ id }) => !ids.includes(id)));
      for (const id of ids) stops.get(id)?.abort();
    },
    subscribe(tell) {
      told.add(tell);
      return () => void told.delete(tell);
    },
    now: () => files,
  };
}

const NONE: readonly never[] = [];
export const useSending = <T>({ subscribe, now }: Sender<T>): readonly Sending<T>[] => useSyncExternalStore(subscribe, now, () => NONE);
