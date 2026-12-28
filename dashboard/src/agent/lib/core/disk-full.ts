/** What a person reads when nothing can be saved anymore. */
export const DISK_FULL = "The disk of this computer is full. Make room, then try again.";

/** SQLite, Node and Docker each have words of their own for it. */
export const isDiskFull = (error: unknown): boolean =>
  /\bENOSPC\b|no space left on device|disk is full|disk quota exceeded/i.test(error instanceof Error ? error.message : String(error));
