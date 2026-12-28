import { api, ApiProblem, problemText } from "@/agent/components/shell/api";

export type LineState =
  | { is: "opening" }
  /** `isNew`: it takes the place of one that is gone. `lost`: something was typed that the old one may not have got. */
  | { is: "open"; isNew?: true; lost?: true }
  | { is: "broken" }
  | { is: "ended"; code: number | null }
  | { is: "failed"; problem: string };

export interface TerminalScreen {
  size(): { cols: number; rows: number };
  /** `again`: what a page has shown before. */
  show(bytes: Uint8Array, again: boolean): void;
  clear(): void;
  state(state: LineState): void;
}

const AGAIN_MS = 1_500;
/** What a terminal says by itself when a program asks it something, and when somebody comes to it or leaves it. */
const ITS_OWN = /^\x1b(?:\[(?:[?>]?[\d;]*(?:\$y|[cnR])|[IO])$|[\]P].)/;

/** Between the terminal on the page and the program: what it writes, and what is typed, in order. */
export class TerminalLine {
  private id = "";
  private at = 0;
  private source: EventSource | null = null;
  private typed: string[] = [];
  private resized = false;
  private sending = false;
  private over = false;
  private failed = false;
  private isNew = false;
  private lost = false;
  private timer?: ReturnType<typeof setTimeout>;

  /** `place`: what to open, for example `{ app: "shop-x1" }`. */
  constructor(private readonly place: Record<string, unknown>, private readonly screen: TerminalScreen) {}

  start(): void {
    this.over = false;
    this.screen.state({ is: "opening" });
    void this.open();
  }

  private async open(): Promise<void> {
    try {
      const { id } = await api<{ id: string }>("/api/agent/terminals", { body: { ...this.place, ...this.screen.size() } });
      if (this.over) return;
      if (id !== this.id) {
        this.isNew = this.id !== "";
        if (this.isNew) {
          // In a new one the same words can do something else: it is in another folder, and no program is open in it.
          this.lost = this.typed.length > 0 || this.sending;
          this.typed = [];
          this.screen.clear();
        }
        Object.assign(this, { id, at: 0 });
      }
      this.listen();
    } catch (error) {
      if (this.over) return;
      // It may be open again much later, after signing in. What is typed now could answer another question then.
      this.failed = true;
      this.typed = [];
      this.screen.state({ is: "failed", problem: problemText(error) });
    }
  }

  private listen(): void {
    this.source?.close();
    const source = (this.source = new EventSource(`/api/agent/terminals/${this.id}?from=${this.at}`));
    source.addEventListener("open", () => {
      this.failed = false;
      this.screen.state({ is: "open", ...(this.isNew ? { isNew: true } : {}), ...(this.lost ? { lost: true } : {}) });
      this.resize();
    });
    source.addEventListener("message", (message) => {
      const { from, bytes, again } = JSON.parse(message.data) as { from: number; bytes: string; again?: true };
      if (from > this.at) this.screen.clear();
      const piece = Uint8Array.from(atob(bytes), (letter) => letter.charCodeAt(0));
      this.at = from + piece.length;
      this.screen.show(piece, again ?? false);
    });
    source.addEventListener("end", (message) => {
      this.stop();
      this.screen.state({ is: "ended", code: (JSON.parse((message as MessageEvent<string>).data) as { code: number | null }).code });
    });
    source.addEventListener("error", () => {
      if (this.source !== source) return;
      this.screen.state({ is: "broken" });
      // Otherwise the browser is already connecting again by itself.
      if (source.readyState === EventSource.CLOSED) this.later(() => void this.open());
    });
  }

  /** `again`: something that a page has shown before was being drawn. What the terminal says to that was said already: a second time, it would be typed into the next command. */
  type(text: string, again = false): void {
    if (this.over || this.failed || (again && ITS_OWN.test(text))) return;
    this.typed.push(text);
    void this.send();
  }

  resize(): void {
    this.resized = true;
    void this.send();
  }

  private async send(): Promise<void> {
    if (this.sending || this.over || !this.id || (!this.typed.length && !this.resized)) return;
    this.sending = true;
    const { id } = this;
    // Programs take Escape and what comes at once as one key. So nothing goes with it.
    const escape = this.typed.indexOf("\x1b");
    const keys = this.typed.splice(0, escape < 0 ? this.typed.length : escape + 1);
    const body = { ...(keys.length ? { text: keys.join("") } : {}), ...(this.resized ? { size: this.screen.size() } : {}) };
    this.resized = false;
    try {
      await api(`/api/agent/terminals/${id}`, { body });
      this.sending = false;
      void this.send();
    } catch (error) {
      if (!(error instanceof ApiProblem)) throw error;
      if (id === this.id && !this.failed) this.typed.unshift(...keys);
      setTimeout(() => { this.sending = false; void this.send(); }, AGAIN_MS);
    }
  }

  private later(work: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(work, AGAIN_MS);
  }

  private stop(): void {
    this.over = true;
    this.pause();
  }

  /** A page that nobody looks at gives its connection back. Browsers allow only six. */
  pause(): void {
    clearTimeout(this.timer);
    this.source?.close();
    this.source = null;
  }

  resume(): void {
    if (!this.over && !this.source && this.id) this.listen();
  }

  /** The program goes on. */
  leave(): void { this.stop(); }

  end(): void {
    this.stop();
    if (this.id) void api(`/api/agent/terminals/${this.id}`, { method: "DELETE" }).catch(() => {});
  }
}
