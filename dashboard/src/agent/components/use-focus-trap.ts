"use client";

/**
 * Focus management for dialogs, drawers and popovers (WCAG 2.1.1 / 2.4.3):
 * when the panel appears move focus in, trap Tab inside, close on Escape, and
 * restore focus to the opener when it goes away. Stacked overlays (a popup
 * that opens a modal) only let the topmost one handle keys.
 *
 * Returns a callback ref so it also works for panels rendered conditionally
 * (e.g. inside AnimatePresence) by an always-mounted component:
 *
 *   const dialogRef = useDialogFocus<HTMLDivElement>(onClose);
 *   {open && <div ref={dialogRef} role="dialog" aria-modal="true">…</div>}
 *
 * Mark a child with data-autofocus to receive initial focus instead of the
 * container itself.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { focusBoundaryIndex, focusFromPlace, removeDialog, type DialogEntry } from "@/agent/lib/dialog-focus";
import { SHORTCUTS } from "@/agent/lib/shortcuts";

const STOPS = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

const stack: DialogEntry<HTMLElement>[] = [];

const tabbable = (el: HTMLElement) =>
  el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0 &&
  getComputedStyle(el).visibility !== "hidden";

export function useDialogFocus<T extends HTMLElement>(onClose: () => void) {
  const nodeRef = useRef<T | null>(null);
  const focused = useRef<Element | null>(null);
  // The trap re-arms when the attached node changes, not on every render.
  const [version, setVersion] = useState(0);
  // Callers pass inline closures; track the latest without re-arming the trap.
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  const setPanel = useCallback((node: T | null) => {
    if (nodeRef.current === node) return;
    nodeRef.current = node;
    focused.current = document.activeElement;
    setVersion((v) => v + 1);
  }, []);

  useEffect(() => {
    const panel = nodeRef.current;
    if (!panel) return;
    // What is in the panel can have taken the focus already.
    const last = panel.contains(document.activeElement) ? focused.current : document.activeElement;
    const entry = { panel, opener: last instanceof HTMLElement ? last : null };
    stack.push(entry);

    const stops = () => Array.from(panel.querySelectorAll<HTMLElement>(STOPS));
    let before: HTMLElement[] = [], at = -1;
    const onFocus = () => {
      const now = stops(), index = now.findIndex((item) => item === document.activeElement);
      if (index !== -1) [before, at] = [now, index];
    };
    document.addEventListener("focusin", onFocus, true);

    const initial = panel.querySelector<HTMLElement>("[data-autofocus]") ?? panel;
    if (initial === panel && !panel.hasAttribute("tabindex")) panel.tabIndex = -1;
    initial.focus();

    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1]?.panel !== panel) return;
      // A live terminal needs every key, and has its own way out.
      if (e.target instanceof Element && e.target.closest("[data-keys-handled]")) return;
      if (e.key === SHORTCUTS.close.keys[0]) {
        // Inline editors use Escape to cancel their draft before closing the panel.
        if (e.target instanceof Element && e.target.closest("[data-escape-handled]")) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const now = stops(), items = now.filter(tabbable);
      if (items.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const index = items.findIndex((item) => item === document.activeElement);
      const next = index === -1
        ? focusFromPlace(before, at, now, tabbable, e.shiftKey)
        : items[focusBoundaryIndex(index, items.length, e.shiftKey) ?? -1];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    };

    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus, true);
      const target = removeDialog(stack, entry, (parent, child) => parent.contains(child));
      // An outgoing overlay must not steal focus from the dialog it opened.
      if (target?.isConnected) target.focus();
    };
  }, [version]);

  return setPanel;
}
