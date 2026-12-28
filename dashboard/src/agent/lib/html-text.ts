import { parse, type DefaultTreeAdapterTypes } from "parse5";

const skip = new Set(["head", "script", "style", "iframe", "noscript", "template", "title"]);
const inline = new Set(["a", "b", "code", "em", "i", "mark", "small", "span", "strong", "sub", "sup", "u"]);

/** Visible text for search snippets and error messages. Always render as plain text. */
export function htmlText(source: string): string {
  const words: string[] = [];
  // Avoid a recursive walk on deeply nested pages. Null is a block boundary.
  const stack: Array<DefaultTreeAdapterTypes.Node | null> = [parse(source)];
  while (stack.length) {
    const node = stack.pop();
    if (!node) { words.push(" "); continue; }
    if ("value" in node) { words.push(node.value); continue; }
    if (!("childNodes" in node)) continue;
    if ("tagName" in node) {
      if (skip.has(node.tagName)) continue;
      if (!inline.has(node.tagName)) { words.push(" "); stack.push(null); }
    }
    for (let i = node.childNodes.length - 1; i >= 0; --i) stack.push(node.childNodes[i]);
  }
  return words.join("").replace(/\s+/g, " ").trim();
}
