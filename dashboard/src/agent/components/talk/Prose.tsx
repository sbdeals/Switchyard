"use client";

import { createContext, memo, useContext } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/** The site in an address, as a browser reads it. */
function siteOf(address: string): string {
  try {
    return new URL(address, "http://switchyard.local").hostname.replace(/^www\.|\.$/g, "");
  } catch {
    return "";
  }
}

/** All sites that a text names, each in front of its path. Letters that nobody sees don't hide one, and browsers take a Chinese full stop for a dot. */
const sitesIn = (text: string): string[] => text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replaceAll("\u3002", ".").split(/[\s"'()<>[\]]+/)
  .flatMap((word) => word.match(/^(?:[^/\\?#]*:)?[/\\]*[^/\\?#]*/)![0].match(/(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]+|\d{1,3}(?:\.\d{1,3}){3}|localhost/giu) ?? [])
  .map((site) => siteOf(`http://${site}`));

/**
 * Where a link really goes, if its text names another site. What an assistant
 * writes can come from a web page it read, so a link must not be able to pretend.
 */
export function linkNote(href: string | undefined, text: string): string | null {
  if (!href || !/^[a-z][a-z0-9+.-]*:|^[/\\]{2}/i.test(href)) return null;
  const goesTo = /^mailto:/i.test(href) ? `http://${href.split("?")[0].split("@").at(-1)}` : href;
  const site = siteOf(goesTo);
  // Letters of another alphabet can look like ours. The browser's own way to write them can't.
  const pretends = sitesIn(text).some((named) => named !== site || site.includes("xn--"));
  return site && pretends ? new URL(goesTo, "http://switchyard.local").host : null;
}

const plain = (node: React.ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plain).join("");
  const { children, alt } = (node && typeof node === "object" && "props" in node ? node.props : {}) as { children?: React.ReactNode; alt?: string };
  return children ? plain(children) : alt ?? "";
};

const InLink = createContext(false);

function Link({ href, children }: { href?: string; children?: React.ReactNode }) {
  const note = linkNote(href, plain(children));
  return (
    <InLink value={true}>
      <a href={href} target="_blank" rel="noopener noreferrer" className="font-medium text-[var(--color-brand)] underline decoration-[var(--color-brand)]/40 underline-offset-[3px] hover:decoration-current">
        {children}
      </a>
      {note && <span className="text-[var(--color-warn)]"> (goes to {note})</span>}
    </InLink>
  );
}

/** Loading a picture tells its server something. A person can still open it. */
function Picture({ src, alt }: { src?: string | Blob; alt?: string }) {
  // In a link, that link counts: a page can't have one in another.
  if (useContext(InLink)) return alt || "Picture";
  return typeof src === "string" ? <Link href={src}>Open the picture{alt ? `: ${alt}` : ""}</Link> : null;
}

const components: Components = {
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
  img: ({ src, alt }) => <Picture src={src} alt={alt} />,
  h1: ({ children }) => <h3 className="display mb-1.5 mt-5 text-xl first:mt-0">{children}</h3>,
  h2: ({ children }) => <h3 className="display mb-1.5 mt-5 text-lg first:mt-0">{children}</h3>,
  h3: ({ children }) => <h4 className="mb-1 mt-4 font-semibold first:mt-0">{children}</h4>,
  p: ({ children }) => <p className="my-2.5 first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-2.5 list-disc space-y-1 pl-5 marker:text-[var(--color-fg-subtle)]">{children}</ul>,
  ol: ({ children }) => <ol className="my-2.5 list-decimal space-y-1 pl-5 marker:text-[var(--color-fg-subtle)]">{children}</ol>,
  blockquote: ({ children }) => <blockquote className="my-2.5 border-l-2 border-[var(--color-border-strong)] pl-3.5 text-[var(--color-fg-muted)]">{children}</blockquote>,
  hr: () => <hr className="my-4 border-[var(--color-rule)]" />,
  pre: ({ children }) => (
    <pre className="my-3 max-h-96 overflow-auto rounded-xl border border-[var(--color-rule)] bg-[var(--color-code-bg)] p-3.5 font-mono text-[13px] leading-relaxed [&_code]:bg-transparent [&_code]:p-0">{children}</pre>
  ),
  code: ({ children }) => <code className="rounded-md bg-[var(--color-surface-hover)] px-1.5 py-0.5 font-mono text-[0.87em]">{children}</code>,
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-xl border border-[var(--color-rule)]"><table className="w-full text-left text-sm">{children}</table></div>
  ),
  th: ({ children }) => <th className="border-b border-[var(--color-rule)] bg-[var(--color-surface)] px-3 py-2 font-medium">{children}</th>,
  td: ({ children }) => <td className="border-b border-[var(--color-rule)] px-3 py-2 align-top [tr:last-child_&]:border-0">{children}</td>,
};

/** What the assistant writes: headings, lists, code. Never raw HTML. */
export const Prose = memo(function Prose({ text }: { text: string }) {
  return (
    <div className="break-words text-[15.5px] leading-[1.62]">
      <Markdown remarkPlugins={[remarkGfm]} components={components}>{text}</Markdown>
    </div>
  );
});
