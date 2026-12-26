import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogQueryBar } from "../components/LogQueryBar";
import { LOG_PRESETS, MAX_SAVED_QUERIES, savedLogQueries } from "./log-saved-queries";

describe("saved log queries", () => {
  it("loads only valid distinct custom filters", () => {
    expect(savedLogQueries(JSON.stringify(["api", null, 0, {}, "   ", "api ", "status:bad", LOG_PRESETS[0].query, "status:>=500"])))
      .toEqual(["api", "status:>=500"]);
    expect(savedLogQueries(null)).toEqual([]);
    expect(savedLogQueries("{")).toEqual([]);
    expect(savedLogQueries("false")).toEqual([]);
    expect(savedLogQueries(JSON.stringify(Array.from({ length: 30 }, (_, index) => String(index))))).toHaveLength(MAX_SAVED_QUERIES);
  });

  it("surfaces the same presets while only offering to save valid custom filters", () => {
    const render = (value: string, error: string | null = null) => renderToStaticMarkup(
      createElement(LogQueryBar, { label: "Filter logs", value, projectId: "alpha", error, onChange: () => {} }),
    );
    const html = render("");
    expect(html).toContain('aria-label="Filter logs"');
    for (const preset of LOG_PRESETS) expect(html).toContain(preset.label);
    expect(html).not.toContain("Save filter");
    expect(render("@level:error")).toContain('aria-pressed="true"');
    expect(render("@level:error")).not.toContain("Save filter");
    expect(render("api")).toContain("Save filter");
    expect(render("status:", "Invalid status")).toContain('aria-invalid="true"');
    expect(render("status:", "Invalid status")).not.toContain("Save filter");
  });
});
