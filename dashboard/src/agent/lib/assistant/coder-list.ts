/** The programs for bigger programming jobs that can work in the assistant's own computer. */
import type { CoderId } from "./types";

interface Coder {
  name: string;
  maker: string;
  /** What the package shop calls it. */
  pack: string;
  program: string;
  size: string;
  /** What it has to reach to be signed in and to think. */
  hosts: readonly string[];
  signIn: readonly string[];
  signOut: readonly string[];
  status: readonly string[];
  /** Where it keeps its sign-in and its conversations, at home. */
  keeps: readonly string[];
  /** Makes it forget its jobs in this folder. */
  forget: (folder: string, sessions: readonly string[]) => readonly (readonly string[])[];
}

/** What Codex deletes stays in the gaps of its databases until they are written anew. */
const NO_GAPS = `import glob, os, sqlite3
for file in glob.glob(os.path.expanduser("~/.codex/*.sqlite")):
    db = sqlite3.connect(file, timeout=20)
    db.execute("VACUUM")
    db.close()`;

export const CODERS: Record<CoderId, Coder> = {
  // https://code.claude.com/docs/en/network-config
  claude: {
    name: "Claude Code", maker: "Anthropic", pack: "@anthropic-ai/claude-code", program: "claude", size: "310 MB",
    hosts: ["api.anthropic.com", "claude.ai", "platform.claude.com"],
    signIn: ["claude", "auth", "login"], signOut: ["claude", "auth", "logout"], status: ["claude", "auth", "status"], keeps: [".claude", ".claude.json"],
    forget: (folder) => [["claude", "purge", "--yes", folder]],
  },
  codex: {
    name: "Codex", maker: "OpenAI", pack: "@openai/codex", program: "codex", size: "420 MB",
    hosts: ["auth.openai.com", "chatgpt.com", "api.openai.com"],
    signIn: ["codex", "login", "--device-auth"], signOut: ["codex", "logout"], status: ["codex", "login", "status"], keeps: [".codex"],
    forget: (_, sessions) => [...sessions.map((session) => ["codex", "delete", "--force", session]), ["python3", "-c", NO_GAPS]],
  },
};

export const CODER_IDS = Object.keys(CODERS) as CoderId[];
export const isCoder = (id: unknown): id is CoderId => typeof id === "string" && Object.hasOwn(CODERS, id);
