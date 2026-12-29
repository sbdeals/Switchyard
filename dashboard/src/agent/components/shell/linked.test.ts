import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Linked } from "./Linked";

const drawn = (text: string) => renderToStaticMarkup(createElement(Linked, { text }));

it("leads to the place that a sentence names, if it is one of ours", () => {
  expect(drawn("There is no key for Anthropic yet. Enter one under Brain.")).toMatch(/^There is no key for Anthropic yet\. Enter one <a [^>]*href="\/agent\/brain">under Brain<\/a>\.$/);
  expect(drawn("Set them up under Kits first.")).toContain('href="/agent/kits"');
  // That is a page of Dokploy, or of Home Assistant.
  expect(drawn("Enter it in Dokploy under Settings, Web Server.")).toBe("Enter it in Dokploy under Settings, Web Server.");
});
