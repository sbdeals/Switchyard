/** Shared with detached CLI workers. Match the prefix even in a larger string
 * and include base64url separators that split ordinary high-entropy patterns. */
export function containsSwitchyardCredential(text: string): boolean {
  return /sy_(?:pair|device|team|mcp)_[\w-]{16,}/i.test(text);
}
