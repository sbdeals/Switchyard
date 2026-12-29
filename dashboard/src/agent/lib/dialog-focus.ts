/** Return a boundary only when Tab would leave the dialog's tab order. */
export function focusBoundaryIndex(activeIndex: number, count: number, backwards: boolean): number | null {
  if (backwards && activeIndex === 0) return count - 1;
  if (!backwards && activeIndex === count - 1) return 0;
  return null;
}

/**
 * Where Tab goes when what had the focus was switched off while it saves, or is
 * gone: on from its place, as on a page without a dialog, not from the top.
 * `before[at]` had the focus, `stops` are there now.
 */
export function focusFromPlace<T>(before: T[], at: number, stops: T[], usable: (stop: T) => boolean, backwards: boolean): T | undefined {
  const order = backwards ? stops.toReversed() : stops;
  const near = (backwards ? before.slice(at) : before.slice(0, at + 1).reverse()).find((stop) => stops.includes(stop));
  return order.slice(near === undefined ? 0 : order.indexOf(near) + 1).find(usable) ?? order.find(usable);
}

export interface DialogEntry<T> {
  panel: T;
  opener: T | null;
}

/** Transfer the return target when an outgoing popover opened another dialog. */
export function removeDialog<T>(
  stack: DialogEntry<T>[],
  entry: DialogEntry<T>,
  contains: (panel: T, target: T) => boolean
): T | null {
  const index = stack.indexOf(entry);
  if (index === -1) return null;
  const topmost = index === stack.length - 1;
  for (const other of stack) {
    if (other !== entry && other.opener !== null && contains(entry.panel, other.opener)) {
      other.opener = entry.opener;
    }
  }
  stack.splice(index, 1);
  return topmost ? entry.opener : null;
}
