import { parseImageReference } from "@/lib/image-ref";

export {
  filterImageTags, parseImageRef, parseImageReference, sortImageTags, withImageTag,
  type ImageRef, type ImageReference, type ImageTag,
} from "@/lib/image-ref";

/** What to say about something that can't be the name of an image, before an app is made of it. Null: it can. */
export function imageNameProblem(text: string): string | null {
  const name = text.trim();
  if (parseImageReference(name)) return null;
  if (/^https?:/i.test(name)) return "That is the address of a page. Type the name of an image, such as nginx or ghcr.io/owner/app.";
  return `“${name.slice(0, 60)}” can't be the name of an image. It has only small letters, numbers and dashes, and no blanks, such as nginx. What you call your app is up to you, later.`;
}
