import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("./client-actions", () => ({ applyDetectedApplicationPortAction: vi.fn() }));

import { RuntimePortDiagnosisCard, RuntimePortDiagnosisDetails } from "../components/service/RuntimePortDiagnosisCard";

describe("runtime port diagnosis card", () => {
  it("shows the observed/routed ports and a specific one-click fix", () => {
    const html = renderToStaticMarkup(createElement(RuntimePortDiagnosisDetails, {
      diagnosis: { domainId: "domain-1", listeningPort: 5006, routedPort: 3000 },
      host: "app.example.invalid",
      pending: false,
      onApply: () => {},
    }));
    expect(html).toContain("App logs report listening on 5006, but the URL routes to 3000.");
    expect(html).toContain("Use port 5006");
    expect(html).toContain("app.example.invalid");
    expect(html).toContain("0.0.0.0");
    expect(html).toContain("enabled aliases");
    expect(html).not.toContain("disabled=");
  });

  it("prevents duplicate fixes while a mutation is pending", () => {
    const html = renderToStaticMarkup(createElement(RuntimePortDiagnosisDetails, {
      diagnosis: { domainId: "domain-1", listeningPort: 8000, routedPort: 3000 },
      pending: true,
      onApply: () => {},
    }));
    expect(html).toContain('disabled=""');
    expect(html).toContain("Updating port");
  });

  it("distinguishes live listener evidence from log-only hints", () => {
    const html = renderToStaticMarkup(createElement(RuntimePortDiagnosisDetails, {
      diagnosis: { domainId: "domain-1", listeningPort: 80, routedPort: 3000, evidence: "sockets" },
      pending: false,
      onApply: () => {},
    }));
    expect(html).toContain("App is listening on 80, but the URL routes to 3000.");
    expect(html).toContain("Use port 80");
    expect(html).not.toContain("logs report");
  });

  it("does not show an invented diagnosis before logs arrive", () => {
    expect(renderToStaticMarkup(createElement(RuntimePortDiagnosisCard, {
      applicationId: "app-1", domainRevision: "domain-1:3000",
    }))).toBe("");
  });
});
