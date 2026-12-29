/** Not where one word or value ends and another begins. Chinese and Japanese are written without spaces. */
const INSIDE = /[^\s"'`,;&=(){}[\]<>|\u3000-\u9fff]/;
const isInWord = (text: string, at: number): boolean => INSIDE.test(text[at - 1] ?? " ") && INSIDE.test(text[at] ?? " ");

/** The first letters of a text, without half a word: it can be half a password, and nobody knows a password by its half. */
export function beginningOf(text: string, length: number): string {
  let end = Math.min(length, text.length);
  while (isInWord(text, end)) end--;
  return text.slice(0, end);
}

/** The same for its last letters. */
export function endOf(text: string, length: number): string {
  let from = Math.max(0, text.length - length);
  while (isInWord(text, from)) from++;
  return text.slice(from);
}
