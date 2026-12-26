import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CatalogBrowser, filterStacks, StackCatalog } from "@/components/vertical-stacks/StackCatalog";
import { Preview, publicSettings, StackSetup } from "@/components/vertical-stacks/StackSetup";
import { buildBlueprint, getStack, VERTICAL_STACKS } from ".";

const stacks = [...VERTICAL_STACKS];
const law = getStack("law-firm")!;

describe("stack catalog", () => {
  it("announces loading and provides searchable cards with named, keyboard-accessible controls", () => {
    expect(renderToStaticMarkup(createElement(StackCatalog))).toContain('role="status"');
    const html = renderToStaticMarkup(createElement(CatalogBrowser, { stacks, canConfigure: true }));
    expect(html).toContain('type="search"');
    expect(html).toContain('aria-label="Filter by category"');
    expect(html).toContain("Hard Local AI Only");
    expect(html).toContain("10 of 10 stacks");
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(10);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(3);
    expect(html).toContain("for Law Firm Case &amp; Discovery Vault");
  });

  it("explains how to recover from empty search results", () => {
    const html = renderToStaticMarkup(createElement(CatalogBrowser, { stacks: [], canConfigure: false }));
    expect(html).toContain("No stacks match");
    expect(html).toContain("Clear filters");
  });

  it("combines case-insensitive search terms across services with category limits", () => {
    expect(filterStacks(stacks, "   JEllYfin   immich ", "Home").map(s => s.id)).toEqual(["family-media"]);
    expect(filterStacks(stacks, "ollama", "Business")).toEqual([]);
    expect(filterStacks(stacks, "local AI only", "Regulated")).toEqual([law]);
    expect(filterStacks(stacks, "", "All")).toEqual(stacks);
    expect(filterStacks(stacks, ".*", "All")).toEqual([]);
  });
});

describe("stack setup", () => {
  it("gives every stack a named dialog, guide, service list and associated public setting labels", () => {
    for (const stack of stacks) {
      const html = renderToStaticMarkup(createElement(StackSetup, { stack, canConfigure: true, onClose() {} }));
      expect(html).toContain('role="dialog"');
      expect(html).toContain('aria-modal="true"');
      const labelledBy = html.match(/aria-labelledby="([^"]+)"/)?.[1];
      expect(html).toContain(`<h2 id="${labelledBy}"`);
      expect(html).toContain('aria-label="Close stack setup"');
      expect(html).toContain("Setup guide");
      expect(html).toContain("<ol ");
      expect(html).toContain("Included services");
      expect(html).toContain("Preview Compose file");
      expect(html.match(/<input /g)).toHaveLength(stack.env.filter(field => !field.secret).length);
      for (const field of stack.env) {
        expect(html).toContain(field.name);
        if (field.secret) {
          expect(html).not.toContain(`name="${field.name}"`);
        } else {
          const input = html.match(new RegExp(`<input [^>]*name="${field.name}"[^>]*>`))?.[0];
          const id = input?.match(/id="([^"]+)"/)?.[1];
          expect(html).toContain(`for="${id}"`);
          expect(input).toContain(`aria-describedby="${id}-hint"`);
          expect(html).toContain(`id="${id}-hint"`);
        }
      }
    }
  });

  it("gives members read-only guidance and keeps secret defaults out of the page", () => {
    const stack = { ...law, env: law.env.map(item => item.secret ? { ...item, default: "sensitive-value" } : item) };
    const html = renderToStaticMarkup(createElement(StackSetup, { stack, canConfigure: false, onClose() {} }));
    expect(html).toContain("Hard Local AI Only");
    expect(html).toContain("Default value");
    expect(html).toContain("Ask an owner or admin");
    expect(html).not.toMatch(/<input |Preview Compose file|sensitive-value/);
  });

  it("serializes only declared public names even when extra fields are inserted into a form", () => {
    const data = new FormData();
    data.set("TZ", "America/New_York");
    data.set("DB_PASSWORD", "sensitive-value");
    data.set("__proto__", "sensitive-value");
    data.set("OLLAMA_BASE_URL", "https://other.test");
    const request = JSON.parse(JSON.stringify(publicSettings(law, data)));
    expect(request).toEqual({ id: law.id, values: { TZ: "America/New_York" } });
    const result = buildBlueprint(request.id, request.values);
    expect(result.compose).toContain("America/New_York");
    expect(result.compose).not.toMatch(/sensitive-value|other\.test/);
  });

  it.each(["compose.yaml", "workflow.json"] as const)("escapes the entire %s preview and provides accessible export controls", (file) => {
    const html = renderToStaticMarkup(createElement(Preview, { file, content: "</pre><script>bad()</script>" }));
    expect(html).toContain('tabindex="0"');
    expect(html).toContain("Copy");
    expect(html).toContain("Download " + file);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });
});
