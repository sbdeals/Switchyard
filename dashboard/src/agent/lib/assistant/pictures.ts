/**
 * The pictures of a message, for a brain that can see. They are made small in
 * the assistant's own closed computer: a picture from outside can be made to
 * break the program that opens it, and in there it can break nothing. What a
 * phone writes into a photo stays out, for example where it was taken.
 */
import "server-only";
import { runInBox } from "../containers";
import { addedFile } from "./added";
import { isPicture } from "./added-line";
import { ASSISTANT, ASSISTANT_USER } from "./home";

/** The engine takes no more with one message. */
const MOST = 10;

/** Brains look at about this many pixels, however big the picture is. The letters on a screenshot stay sharp. */
const SMALLER = `
import io, sys
from PIL import Image, ImageOps
import pillow_heif
pillow_heif.register_heif_opener()
with Image.open(io.BytesIO(sys.stdin.buffer.read())) as picture:
    picture = ImageOps.exif_transpose(picture)
    picture.thumbnail((1568, 1568))
    picture = picture.convert("RGBA")
    page = Image.new("RGB", picture.size, "white")
    page.paste(picture, mask=picture)
out = io.BytesIO()
page.save(out, "JPEG", quality=88, subsampling=0)
sys.stdout.buffer.write(out.getvalue())
`;

/** `names`: what was added to a message. Each picture comes back as a small JPEG, in letters. One that can't be opened is left out. */
export async function picturesOf(names: readonly string[]): Promise<string[]> {
  const pictures: string[] = [];
  for (const name of names.filter(isPicture)) {
    if (pictures.length === MOST) break;
    const file = await addedFile(name);
    if (!file) continue;
    try {
      const { code, bytes, err } = await runInBox(ASSISTANT, ["sh", "-c", 'ulimit -v 1200000; exec timeout 60 python3 -I -c "$1"', "sh", SMALLER], { user: String(ASSISTANT_USER), input: file.bytes });
      if (code !== 0) throw new Error(err.trim().split("\n").at(-1)?.slice(0, 200));
      pictures.push(bytes.toString("base64"));
    } catch (error) {
      console.warn("[assistant] opening a picture:", error instanceof Error ? error.message : error);
    }
  }
  return pictures;
}
