/** How a file that the owner added stands in a message: a line for each, below the words. */
const LINE = /^\[Added file: (.+)\]$/;

export const withFiles = (words: string, files: readonly string[]): string => [words.trim(), ...files.map((name) => `[Added file: ${name}]`)].filter(Boolean).join("\n");

/** The words of the button. Whoever clicks it means every file of the message, so nobody has to guess. */
export const filingWish = (several: boolean): string => `File ${several ? "these" : "this"} with my papers`;
export const isFilingWish = (words: string): boolean => [true, false].some((several) => words.trim() === filingWish(several));

export const isPicture = (name: string): boolean => /.\.(jpe?g|png|gif|webp|hei[cf]|avif|tiff?|bmp)$/i.test(name);

export function wordsAndFiles(text: string): { words: string; files: string[] } {
  const lines = text.trimEnd().split("\n");
  const files: string[] = [];
  for (let name = LINE.exec(lines.at(-1) ?? "")?.[1]; name; name = LINE.exec(lines.at(-1) ?? "")?.[1]) {
    files.unshift(name);
    lines.pop();
  }
  return { words: lines.join("\n").trimEnd(), files };
}
