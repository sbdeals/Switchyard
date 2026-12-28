"use client";

import "@xterm/xterm/css/xterm.css";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { copyText } from "@/agent/components/shell/copy";
import { TerminalLine, type LineState } from "./line";

const THEME = {
  background: "#07070b", foreground: "#d9d9e6", cursor: "#a06bff", cursorAccent: "#07070b", selectionBackground: "#a06bff59",
  black: "#1b1b26", red: "#ff6b6b", green: "#3ecf8e", yellow: "#f5b84a", blue: "#6ea8fe", magenta: "#c08bff", cyan: "#4fd1d9", white: "#d9d9e6",
  brightBlack: "#8888a0", brightRed: "#ff8f8f", brightGreen: "#6fe3b0", brightYellow: "#ffd07a", brightBlue: "#9cc4ff", brightMagenta: "#d6b3ff", brightCyan: "#85e4ea", brightWhite: "#ffffff",
};
/** What a phone's keyboard doesn't have. */
const KEYS = [["Esc", "\x1b"], ["Tab", "\t"], ["Ctrl C", "\x03"], ["↑", "\x1b[A"], ["↓", "\x1b[B"]] as const;

/**
 * A real terminal. It fills the element around it, which has to have a height.
 * `place` says what to open (see /api/agent/terminals) and has to stay the same.
 */
export function LiveTerminal({ place, label, whenDone, leaveTo }: {
  place: Record<string, unknown>;
  label: string;
  /** Instead of "It ended.", when it ended well. */
  whenDone?: string;
  /** Where F6 goes, because Tab belongs to the terminal. */
  leaveTo?: () => HTMLElement | null;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const line = useRef<TerminalLine | null>(null);
  const [state, setState] = useState<LineState>({ is: "opening" });
  const [round, setRound] = useState(0);
  const placeNow = useEffectEvent(() => place);
  const leave = useEffectEvent(() => { leaveTo?.()?.focus(); });

  useEffect(() => {
    let gone = false;
    let end = () => {};
    void (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/addon-web-links")]);
      if (gone || !holder.current) return;
      const terminal = new Terminal({
        theme: THEME, fontFamily: getComputedStyle(holder.current).fontFamily, fontSize: 13, lineHeight: 1.25, cursorBlink: true, scrollback: 5_000,
        // In a program that listens to the mouse, text is chosen with this key held down (Shift elsewhere).
        macOptionClickForcesSelection: true,
        // Addresses that a program marks as links. The others are found by the addon below.
        linkHandler: { activate: (_event, address) => { window.open(address, "_blank", "noopener"); } },
      });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.loadAddon(new WebLinksAddon((event, address) => { event.preventDefault(); window.open(address, "_blank", "noopener"); }));
      terminal.open(holder.current);
      fit.fit();
      let again = false;
      const mine = new TerminalLine(placeNow(), {
        size: () => ({ cols: terminal.cols, rows: terminal.rows }),
        // It draws one after the other, and some of them much later. In between, somebody can type.
        show: (bytes, old) => {
          terminal.write("", () => { again = old; });
          terminal.write(bytes, () => { again = false; });
        },
        clear: () => terminal.reset(),
        state: setState,
      });
      line.current = mine;
      terminal.attachCustomKeyEventHandler((event) => keyIsForProgram(terminal, event, leave));
      terminal.onData((text) => mine.type(text, again));
      terminal.onResize(() => mine.resize());
      const watch = new ResizeObserver(() => { if (holder.current?.clientHeight) fit.fit(); });
      watch.observe(holder.current);
      const seen = () => { if (document.hidden) mine.pause(); else mine.resume(); };
      document.addEventListener("visibilitychange", seen);
      mine.start();
      terminal.focus();
      end = () => {
        document.removeEventListener("visibilitychange", seen);
        watch.disconnect();
        mine.leave();
        terminal.dispose();
      };
    })();
    return () => { gone = true; end(); };
  }, [round]);

  const over = state.is === "ended" || state.is === "failed";
  return (
    <div className="flex h-full min-h-0 flex-col bg-[#07070b] text-[#d9d9e6]">
      <div data-keys-handled role="group" aria-label={`${label}. Press F6 to leave it.`} className="relative min-h-0 flex-1 p-3">
        <div ref={holder} className="h-full w-full overflow-hidden font-mono" />
      </div>
      <div role="status" className="empty:hidden border-t border-white/10 px-3.5 py-2 text-[13px] text-[#b9b9ca]">
        {state.is === "broken" && "The connection is gone. Trying again…"}
        {state.is === "open" && state.isNew && `The terminal before this one is gone, so this is a new one.${state.lost ? " What you typed last may not have arrived." : ""}`}
        {over && (
          <span className="flex items-center justify-between gap-3">
            {state.is === "failed" ? state.problem : state.code === 0 && whenDone ? whenDone : `It ended${state.code ? ` with the number ${state.code}` : ""}.`}
            <button type="button" autoFocus onClick={() => setRound(round + 1)} className="shrink-0 rounded-md border border-white/20 px-2.5 py-1 text-[#ffffff] hover:bg-white/10">Open it again</button>
          </span>
        )}
      </div>
      {!over && (
        <div className="hidden gap-1.5 overflow-x-auto border-t border-white/10 px-2 py-1.5 pointer-coarse:flex">
          {KEYS.map(([name, keys]) => (
            <button key={name} type="button" onClick={() => line.current?.type(keys)} className="min-h-9 min-w-11 rounded-md border border-white/15 px-2.5 font-mono text-[13px] text-[#d9d9e6] active:bg-white/15">{name}</button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Copying and pasting with the keys everybody knows. Everything else goes to the program. */
function keyIsForProgram(terminal: Terminal, event: KeyboardEvent, leave: () => void): boolean {
  if (event.key === "F6") {
    if (event.type === "keydown") { event.preventDefault(); leave(); }
    return false;
  }
  if (!event.ctrlKey || event.altKey || event.metaKey) return true;
  const key = event.key.toLowerCase();
  if (key === "v") return false;
  if (key === "c" && terminal.hasSelection()) {
    if (event.type === "keydown") {
      event.preventDefault();
      void copyText(terminal.getSelection()).catch(() => {});
      terminal.clearSelection();
    }
    return false;
  }
  return true;
}
