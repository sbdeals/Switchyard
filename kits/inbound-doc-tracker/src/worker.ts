import type { createAI } from "./ai.js";
import type { Alerts } from "./alerts.js";
import { classify } from "./classifier.js";
import { transition, type Classification } from "./model.js";
import type { DocumentStore } from "./store.js";

export class Worker {
  private readonly queue = new Set<string>();
  private running?: Promise<void>;
  private current?: string;
  private stopped = false;

  constructor(
    private store: DocumentStore,
    private ai: ReturnType<typeof createAI>,
    private alerts: Alerts,
  ) {}

  // The store is the durable queue. Repair interruptions on startup and on
  // subsequent scans, allowing temporary database outages to clear.
  async recover() {
    for (const doc of (await this.store.list()).reverse()) {
      if (doc.id === this.current) continue;
      if (doc.status === "classifying") {
        await this.store.edit(doc.id, state => {
          if (state.document.status === "classifying" && this.current !== doc.id) {
            transition(state, "received", "Recovered interrupted classification", new Date().toISOString());
          }
        });
      }
      if (doc.status === "received" || doc.status === "classifying") this.enqueue(doc.id);
    }
  }

  enqueue(id: string) {
    if (this.stopped) return;
    this.queue.add(id);
    if (this.running) return;
    this.running = this.drain();
  }

  private async drain() {
    while (this.queue.size && !this.stopped) {
      const id = this.queue.values().next().value!;
      this.queue.delete(id);
      this.current = id;
      try {
        await this.process(id);
      } catch {
        console.error("Processing interrupted. Will recover from store.", id);
      }
    }
    this.current = undefined;
    this.running = undefined;
  }

  private async process(id: string) {
    const claimed = await this.store.edit(id, state => {
      if (state.document.status !== "received") return false;
      transition(state, "classifying", "Classification started", new Date().toISOString());
      return true;
    });
    if (!claimed) return;
    const { document, payload } = await this.store.detail(id);
    const started = performance.now();
    let classification: Classification | null = null;
    try {
      classification = await classify(this.ai, document, payload);
    } catch {
      // The error stage is recorded below without exposing untrusted response data.
    }
    const elapsed = Math.round(performance.now() - started);
    const alert = await this.store.edit(id, state => {
      const now = new Date().toISOString();
      state.document.classification = classification;
      state.document.classificationMs = elapsed;
      if (!classification) {
        transition(state, "error", "Model unavailable or returned invalid fields", now);
      } else if (classification.missingItems.length) {
        // Model output can echo confidential document fields. Keep those out
        // of the timeline and alert history, including after a retry.
        transition(state, "missing_info", "Missing information. See extracted fields.", now);
      } else {
        transition(state, "in_review", "Ready for review", now);
      }
      return state.alerts.find(a => !a.resolvedAt);
    });
    await this.alerts.deliver(alert);
  }

  async stop() {
    this.stopped = true;
    await this.running;
  }
}
