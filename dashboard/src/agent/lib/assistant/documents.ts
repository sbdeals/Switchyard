/**
 * The text of a paper. PDF, Word and Excel files are opened in the assistant's
 * own closed computer: a file from outside can be made to break the program
 * that reads it, and in there it can break nothing.
 */
import "server-only";
import { runInBox } from "../containers";
import { Refusal } from "../core/route";
import { readyParts } from "../kits/state";
import { activeBrain } from "../models/brain";
import { ASSISTANT, ASSISTANT_USER } from "./home";

const READER = `
import io, sys
kind, data, out, size = sys.argv[1], io.BytesIO(sys.stdin.buffer.read()), [], 0
def add(text):
    global size
    out.append(text); size += len(text)
    return size > 2000000
if kind == "pdf":
    from pypdf import PdfReader
    reader = PdfReader(data)
    if reader.is_encrypted and not reader.decrypt(""): sys.exit(7)
    for number, page in enumerate(reader.pages, 1):
        text = (page.extract_text() or "").strip()
        if text and add(f"[page {number}]\\n{text}"): break
elif kind == "docx":
    import docx
    from docx.text.paragraph import Paragraph
    for block in docx.Document(data).iter_inner_content():
        rows = [block.text] if isinstance(block, Paragraph) else [" | ".join(cell.text.strip() for cell in row.cells) for row in block.rows]
        if any([add(row) for row in rows if row.strip()]): break
else:
    import openpyxl
    for sheet in openpyxl.load_workbook(data, read_only=True, data_only=True):
        add(f"[sheet {sheet.title}]")
        for row in sheet.iter_rows(values_only=True):
            cells = ["" if cell is None else str(cell) for cell in row]
            while cells and not cells[-1]: cells.pop()
            if cells and add(" | ".join(cells)): break
sys.stdout.buffer.write("\\n".join(out).encode("utf-8", "replace"))
`;

const PAPER: Record<string, string> = { pdf: "pdf", docx: "docx", xlsx: "xlsx", xlsm: "xlsx" };

/** Who turns a picture of a paper into text. */
const forPictures = () => (readyParts().includes("papers")
  ? "Add it to the owner's papers with papers_add, which reads it, and then use papers_read."
  : "The kit “Office” reads scans and photos of papers: the owner can set it up under Kits.");

/** There is no text in it. Brains that can see get the ones that are added to a message (see pictures.ts). */
export async function aboutPicture(name: string, added: boolean): Promise<string> {
  const sees = (await activeBrain())?.vision;
  const what = !sees ? `${name} is a picture, and your brain can't look at pictures. The owner can choose one that can, under Brain.`
    : added ? `${name} is a picture. You see it already: it came with the message.`
    : `${name} is a picture. You only see those that the owner adds to a message, so ask for that.`;
  return `${what} If it shows a paper: ${forPictures()}`;
}

const endingOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? "";

/** Also reads what an old Windows program wrote. Null: this is not text. */
function plainText(bytes: Buffer): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes.subarray(0, 8192).includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return new TextDecoder("windows-1252").decode(bytes); }
}

export async function textOf(name: string, bytes: Buffer, signal?: AbortSignal): Promise<string> {
  const kind = PAPER[endingOf(name)];
  if (!kind) {
    const text = plainText(bytes);
    if (text === null) throw new Refusal(`${name} is a kind of file that can't be read here.`);
    return text;
  }
  // In bounds: what is in there with it, the assistant itself, must not run out of memory.
  const { code, out, err } = await runInBox(ASSISTANT, ["sh", "-c", 'ulimit -v 1200000; exec timeout 90 python3 -I -c "$1" "$2"', "sh", READER, kind], { user: String(ASSISTANT_USER), input: bytes, signal, most: 10_000_000 });
  if (code === 7) throw new Refusal(`${name} is locked with a password.`);
  if (code !== 0) {
    console.warn(`[assistant] reading a ${kind}:`, code, err.trim().split("\n").at(-1)?.slice(0, 200));
    throw new Refusal(code === 124 ? `${name} is too long to read.` : `${name} can't be read. It may be damaged.`);
  }
  if (!out.trim()) throw new Refusal(kind === "pdf" ? `${name} is a scan: a picture of a paper, without text. ${forPictures()}` : `${name} is empty.`);
  return out;
}

/** Cuts a long text at the ends of lines. */
export function partsOf(text: string, most = 10_000): string[] {
  const parts: string[] = [];
  for (let at = 0; at < text.length;) {
    const cut = at + most >= text.length ? text.length : text.lastIndexOf("\n", at + most);
    const end = cut > at + most / 2 ? cut : Math.min(text.length, at + most);
    parts.push(text.slice(at, end).replace(/^\n/, ""));
    at = end;
  }
  return parts.length ? parts : [""];
}
