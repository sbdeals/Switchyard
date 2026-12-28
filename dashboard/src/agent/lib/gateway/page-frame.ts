/** What a small model leaves out of a page: it writes a heading and two lines, and calls that a web page. */

/** Large enough to read, in the middle, and dark where the visitor's screen is dark. */
const STYLE = `<style>
:root { color-scheme: light dark }
body { margin: 0; min-height: 100vh; box-sizing: border-box; padding: 2rem; display: grid; place-content: center; font: 1.25rem/1.6 system-ui, sans-serif; background: light-dark(#fbf6ec, #17131f); color: light-dark(#2b2333, #f2ebf8) }
body > * { max-width: 42rem }
h1 { margin: 0 0 1.5rem; font-size: clamp(2.25rem, 8vw, 4rem); line-height: 1.1; letter-spacing: -.02em; text-wrap: balance }
p { margin: 0 0 .75rem }
a { color: light-dark(#8a4b00, #ffc46b) }
img { max-width: 100%; height: auto; border-radius: .75rem }
</style>`;

const LOOKS_LIKE_SOMETHING = /<style|<link\b|<script|\s(?:style|class|bgcolor)\s*=/i;
const START = /^\s*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>\s*)?(?:<head\b[^>]*>\s*)?/i;
const written = (text: string) => text.replace(/[&<>]/g, (letter) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[letter]!);

/**
 * Without the kind of its letters, "5 pm" turned into "5â€¯pm", and without a
 * width a page is tiny on a phone. Whatever is there stays as it is; one that
 * has no looks of its own gets plain ones.
 */
export function framed(html: string, title: string): string {
  const missing = [
    /<meta\b[^>]*charset/i.test(html) ? "" : '<meta charset="utf-8">',
    /<meta\b[^>]*viewport/i.test(html) ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    /<title[\s>]/i.test(html) ? "" : `<title>${written(title)}</title>`,
    LOOKS_LIKE_SOMETHING.test(html) ? "" : STYLE,
  ].filter(Boolean);
  if (!missing.length) return html;
  const start = START.exec(html)![0];
  return `${/<!doctype/i.test(html) ? "" : "<!doctype html>\n"}${start}${missing.join("\n")}\n${html.slice(start.length)}`;
}
