import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentProps, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DeleteConfirmDialog } from "../components/DeleteConfirmDialog";
import { DangerZone } from "../components/service/primitives";
import { deleteImpact, serviceDeleteImpact } from "./delete-impact";
import type { Service } from "./dokploy";

// Render the actual dialog without a browser; focus and interaction are covered
// by the local browser proof. Portals only change where the markup is mounted.
vi.mock("react-dom", () => ({ createPortal: (children: ReactNode) => children }));
vi.mock("@/agent/components/use-focus-trap", () => ({ useDialogFocus: () => undefined }));
vi.mock("@/agent/lib/client-actions", () => ({}));

beforeEach(() => {
  vi.stubGlobal("document", { body: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDialog(props: Partial<ComponentProps<typeof DeleteConfirmDialog>> = {}) {
  return renderToStaticMarkup(createElement(DeleteConfirmDialog, {
    name: "My app",
    resource: "service",
    impact: ["Service configuration"],
    onConfirm: vi.fn(async () => ({ ok: true })),
    onClose: vi.fn(),
    onDeleted: vi.fn(),
    ...props,
  }));
}

describe("DeleteConfirmDialog markup", () => {
  it("labels the modal and confirmation input with their visible text", () => {
    const html = renderDialog();
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    const title = html.match(/aria-labelledby="([^"]+)"/)?.[1];
    const description = html.match(/aria-describedby="([^"]+)"/)?.[1];
    const input = html.match(/<input id="([^"]+)"/)?.[1];
    expect(title).toBeTruthy();
    expect(description).toBeTruthy();
    expect(input).toBeTruthy();
    expect(html).toContain(`<h2 id="${title}"`);
    expect(html).toContain("Delete service?</h2>");
    expect(html).toContain(`<p id="${description}"`);
    expect(html).toContain("cannot be undone.");
    expect(html).toContain(`<label for="${input}"`);
    expect(html).toContain("to confirm. Capital letters matter.");
  });

  it("starts with an empty name, disabled delete, and available cancel", () => {
    const onConfirm = vi.fn(async () => ({ ok: true }));
    const html = renderDialog({ onConfirm });
    const input = html.match(/<input\b[^>]*>/)?.[0];
    const submit = html.match(/<button\b[^>]*type="submit"[^>]*>/)?.[0];
    const cancel = html.match(/<button\b[^>]*type="button"[^>]*>/)?.[0];
    expect(input).toContain('value=""');
    expect(input).toContain('autoComplete="off"');
    expect(submit).toContain('disabled=""');
    expect(cancel).toBeTruthy();
    expect(cancel).not.toContain('disabled=""');
    expect(html).toContain('aria-busy="false"');
    expect(html).not.toContain('role="alert"');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("renders project counts as a list and says what stays", () => {
    const empty = { kind: "application" as const, env: null, domains: [], mounts: [], deployments: [] };
    const impact = deleteImpact([
      { ...empty, domains: [{}, {}], mounts: [{ type: "volume" }, { type: "file" }] },
      empty,
      { ...empty, kind: "database" },
    ], 2);
    const html = renderDialog({ resource: "project", impact });
    for (const item of ["2 environments", "3 services", "2 domains", "1 mounted file"]) {
      expect(html).toContain(`<li>${item}</li>`);
    }
    expect(html).toContain("What was saved in volumes and folders stays on this computer, but nothing uses it anymore.");
  });

  it("renders service configuration, variables, deployments, and mounted files", () => {
    const html = renderDialog({ impact: serviceDeleteImpact({
      kind: "application",
      env: "MODE=test\nPORT=8080",
      domains: [{}],
      mounts: [{ type: "volume" }, { type: "bind" }, { type: "file" }],
      deployments: [{}, {}, {}],
    }) });
    for (const item of [
      "Service configuration and containers", "1 domain", "1 mounted file",
      "2 environment variables", "3 deployments",
    ]) {
      expect(html).toContain(`<li>${item}</li>`);
    }
    expect(html).not.toContain("MODE=test");
    expect(html).not.toContain("PORT=8080");
  });

  it("says when the list isn't complete yet", () => {
    expect(renderDialog({ looking: true })).toContain("<li>Service configuration</li><li>Looking for what it has saved…</li>");
    expect(renderDialog()).not.toContain("Looking for");
  });

  it("escapes resource names and impact text instead of rendering HTML", () => {
    const html = renderDialog({
      name: '<script>alert("x")</script> & app',
      impact: ["<img src=x>"],
    });
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; app");
    expect(html).toContain("<li>&lt;img src=x&gt;</li>");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
  });

  it("says nothing about saved data when a destination is deleted", () => {
    const html = renderDialog({
      resource: "destination",
      impact: ["S3 destination configuration", "Backup schedules linked to this destination"],
      volumeNotice: false,
    });
    expect(html).toContain("Delete destination?</h2>");
    expect(html).toContain("<li>S3 destination configuration</li>");
    expect(html).toContain("<li>Backup schedules linked to this destination</li>");
    expect(html).not.toContain("stays on this computer");
  });
});

describe("Delete during a deployment", () => {
  const danger = (service: object) => renderToStaticMarkup(createElement(DangerZone, {
    service: { name: "My app", ...service } as Service, message: "Removes the service.", onDeleted: vi.fn(),
  }));
  const deployments = (status: string) => [{ deploymentId: "build", status, createdAt: "2026-01-01T12:00:00Z" }];

  it.each(["application", "compose"])("waits for the deployment and says how to stop a build that hangs (%s)", (kind) => {
    const building = danger({ kind, status: "running", deployments: deployments("running") });
    expect(building).toContain('disabled=""');
    expect(building).toContain("Kill Build");
    for (const status of ["done", "error"]) {
      const finished = danger({ kind, status, deployments: deployments(status) });
      expect(finished).not.toContain('disabled=""');
      expect(finished).not.toContain("Kill Build");
    }
  });

  it("doesn't mention builds for databases and other actions", () => {
    expect(danger({ kind: "database", status: "running" })).not.toContain("Kill Build");
    expect(danger({ kind: "application", status: "done", pendingAction: "stop" })).not.toContain("Kill Build");
  });
});
