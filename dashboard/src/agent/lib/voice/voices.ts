/** The voices it can speak with. They are inside of its image: voice/voices.jsonl has the same names. */
export const VOICES = [
  { name: "Hadley", from: "American", sounds: "calm and kind" },
  { name: "Harper", from: "American", sounds: "clear and friendly" },
  { name: "Everly", from: "American", sounds: "soft and relaxed" },
  { name: "Trevor", from: "American", sounds: "deep and lively" },
  { name: "Preston", from: "American", sounds: "deep and steady" },
  { name: "Imogen", from: "British", sounds: "cheerful and open" },
  { name: "Tilly", from: "British", sounds: "bright and warm" },
  { name: "Edwin", from: "British", sounds: "firm and attentive" },
  { name: "Toby", from: "British", sounds: "quick, with a smile" },
] as const;

export const isVoice = (name: unknown): name is string => VOICES.some((voice) => voice.name === name);
