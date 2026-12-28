/**
 * Browsers give a page the clipboard only over https and on this computer
 * itself. The older way also works from another computer in the house.
 * It throws if nothing was copied.
 */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch (error) {
    if (!theOlderWay(text)) throw error;
  }
}

function theOlderWay(text: string): boolean {
  try {
    const before = document.activeElement;
    const box = Object.assign(document.createElement("textarea"), { value: text });
    box.style.cssText = "position:fixed;opacity:0";
    // Inside of an open dialog or form, so that a focus trap doesn't take the selection away.
    (before?.parentElement ?? document.body).append(box);
    box.select();
    const done = document.execCommand("copy");
    box.remove();
    if (before instanceof HTMLElement) before.focus();
    return done;
  } catch {
    // Browsers will drop it one day.
    return false;
  }
}
