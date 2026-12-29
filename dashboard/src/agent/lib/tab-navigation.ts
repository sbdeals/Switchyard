/** Horizontal tablists use automatic activation and wrap at either end. */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count < 1 || current < 0 || current >= count) return null;
  switch (key) {
    case "ArrowRight":
      return (current + 1) % count;
    case "ArrowLeft":
      return (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** A tab that was opened by a link can lie beyond the edge of its row: nobody would see which one is open. */
export function bringIntoView(tab: HTMLElement | null) {
  const row = tab?.parentElement;
  if (!row) return;
  const left = tab.offsetLeft - row.offsetLeft;
  if (left < row.scrollLeft || left + tab.offsetWidth > row.scrollLeft + row.clientWidth) {
    row.scrollLeft = left - (row.clientWidth - tab.offsetWidth) / 2;
  }
}
