/** Settings for one model. The owner's permissions apply regardless of these choices. */
export const EFFORTS = ["auto", "none", "low", "medium", "high"] as const;
export interface ModelOptions {
  turns: number;
  tools: "full" | "basic";
  reasoning: typeof EFFORTS[number];
  hints: boolean;
  output: number | null;
}

export const DEFAULT_OPTIONS: ModelOptions = { turns: 90, tools: "full", reasoning: "auto", hints: false, output: null };

/** These versions accept a thinking budget instead of an effort level. */
export const WITH_BUDGET = /claude-(haiku-4-5|sonnet-4-5|opus-4-5|opus-4-1)/;
