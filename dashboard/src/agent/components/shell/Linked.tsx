import Link from "next/link";

/** Only places that nothing else has by that name: Dokploy and Home Assistant have settings, too. */
const PLACES: Readonly<Record<string, string>> = { "under Brain": "/agent/brain", "under Kits": "/agent/kits" };

/** Many sentences say where something can be changed. Here those words lead there. */
export function Linked({ text }: { text: string }) {
  return text.split(/\b(under (?:Brain|Kits))\b/).map((piece, i) => (PLACES[piece]
    ? <Link key={i} href={PLACES[piece]} className="font-medium underline underline-offset-2">{piece}</Link>
    : piece));
}
