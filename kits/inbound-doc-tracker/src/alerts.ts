import { HttpError } from "./http.js";
import { active, raise, type Document, type Alert } from "./model.js";
import { destination } from "./network.js";
import type { DocumentStore } from "./store.js";
import { sendWebhook, validateWebhookSecret } from "./webhook.js";

function problem(document: Document, now: number, sla: number): Alert["kind"] | undefined {
  const { status } = document;
  if (status === "missing_info" || status === "error") return status;
  if (status !== "completed" && now - Date.parse(document.updatedAt) >= sla) return "stalled";
}

export class Alerts {
  private readonly sla: number;
  private readonly url?: string;
  private readonly secret?: string;

  constructor(private store: DocumentStore, env: NodeJS.ProcessEnv) {
    this.sla = Number(env.SLA_STALLED_MINUTES || 60) * 60_000;
    if (!Number.isFinite(this.sla) || this.sla < 0) throw new Error("Invalid SLA_STALLED_MINUTES");
    if (env.ALERT_WEBHOOK_URL) this.url = destination(env.ALERT_WEBHOOK_URL, false).href;
    this.secret = validateWebhookSecret(env.ALERT_WEBHOOK_SECRET);
  }

  async acknowledge(id: string) {
    const entry = (await this.store.alerts()).find(alert => alert.id === id);
    if (!entry) throw new HttpError(404, "Alert not found");
    return this.store.edit(entry.documentId, state => {
      const alert = state.alerts.find(a => a.id === id)!;
      if (active(alert)) state.document.activeAlerts--;
      alert.acknowledgedAt ??= new Date().toISOString();
      return alert;
    });
  }

  async deliver(alert?: Alert) {
    if (!this.url || !alert || !active(alert) || alert.deliveredAt) return;
    if (alert.nextAttemptAt && Date.parse(alert.nextAttemptAt) > Date.now()) return;

    // Reserve delivery for one minute under the same row lock as transitions.
    // A failed POST or a crash leaves this alert eligible for a later sweep.
    const reserved = await this.store.edit(alert.documentId, state => {
      const current = state.alerts.find(a => a.id === alert.id)!;
      if (!active(current) || current.deliveredAt) return false;
      if (current.nextAttemptAt && Date.parse(current.nextAttemptAt) > Date.now()) return false;
      current.nextAttemptAt = new Date(Date.now() + 60_000).toISOString();
      return true;
    });
    if (!reserved) return;
    const { id, documentId, kind, createdAt } = alert;
    try {
      // Never forward client data, document text or model output.
      await sendWebhook(this.url, { id, documentId, kind, createdAt }, this.secret);
    } catch {
      console.warn("Alert webhook failed. Will retry on sweep.", id);
      return;
    }
    await this.store.edit(documentId, state => {
      const current = state.alerts.find(a => a.id === id)!;
      current.nextAttemptAt = null;
      current.deliveredAt = new Date().toISOString();
    });
  }

  async sweep() {
    const documents = await this.store.list();
    const now = Date.now();
    let created = 0;
    for (const doc of documents) {
      if (doc.activeAlerts || !problem(doc, now, this.sla)) continue;
      const added = await this.store.edit(doc.id, state => {
        const kind = problem(state.document, now, this.sla);
        if (!kind || state.document.activeAlerts) return false;
        const message = kind === "stalled" ? "Exceeded SLA in " + state.document.status : "Needs operator attention";
        raise(state, kind, message, new Date(now).toISOString());
        return state.document.activeAlerts > 0;
      });
      if (added) created++;
    }
    const alerts = (await this.store.alerts()).filter(active);
    for (const alert of alerts) await this.deliver(alert);
    return { scanned: documents.length, created, activeAlerts: alerts.length };
  }
}
