/**
 * Claude Code and Codex are a user of their own in the assistant's computer.
 * The assistant can't open their home, where the owner's sign-in is, and they
 * can't open the assistant's, with its keys, its memory and its conversations.
 * Nobody in there can become somebody else: the box has no rights for that, and
 * who a program runs as is said from outside, each time one is started.
 *
 * What they share is the workspace. It belongs to a group that both are in.
 */
import "server-only";
import { boxState, runInBox, type Ran } from "../containers";
import { ASSISTANT, ASSISTANT_USER, HELPER_HOME, HELPER_USER, HELPER_WORKSPACE, SHARED_GROUP } from "./home";

/** With its group: Docker would put a user without one into the administrator's. */
const userOf = (id: number) => `${id}:${id}`;
export const HELPER = userOf(HELPER_USER);
/** The one for everybody is the assistant's (runtime.ts). */
export const HELPER_TEMP = `${HELPER_HOME}/tmp`;
const MOVED = `${HELPER_HOME}/.moved-in`;

const soon = () => ({ signal: AbortSignal.timeout(20_000) });
const asAssistant = (command: string[]): Promise<Ran> => runInBox(ASSISTANT, command, { user: userOf(ASSISTANT_USER), ...soon() });
const asHelper = (script: string, file = "", input?: Buffer): Promise<Ran> => runInBox(ASSISTANT, ["sh", "-c", `umask 077; ${script}`, "sh", file], { user: HELPER, ...soon(), ...(input ? { input } : {}) });

// ---- where they were before ---------------------------------------------------------------------------------------

const OLD_HOME = "/opt/data/home";
const OLD_PROGRAMS = "/opt/data/.local";
const OLD_PACKS = ["@anthropic-ai/claude-code", "@openai/codex"].map((pack) => `${OLD_PROGRAMS}/lib/node_modules/${pack}`);
/** What of it is the sign-in. The assistant could write there, so the rest stays behind: some of it would run by itself. */
const SIGN_IN: Record<string, readonly string[]> = {
  ".claude/.credentials.json": ["claudeAiOauth"],
  ".claude.json": ["oauthAccount", "primaryApiKey", "customApiKeyResponses", "hasCompletedOnboarding", "lastOnboardingVersion", "theme"],
  ".codex/auth.json": ["auth_mode", "OPENAI_API_KEY", "tokens", "last_refresh"],
};

function only(parts: readonly string[], text: string): object | null {
  try {
    const all = Object.entries(JSON.parse(text) as object).filter(([part]) => parts.includes(part));
    return all.length ? Object.fromEntries(all) : null;
  } catch { return null; }
}

async function moveIn(): Promise<void> {
  const isNew = (await asHelper(`[ ! -e ${MOVED} ]`)).code === 0;
  // After that they are only there again when an old copy was put back.
  if (!isNew && !(await asAssistant(["ls", "-d", ...OLD_PACKS])).out) return;
  if (isNew) {
    for (const [file, parts] of Object.entries(SIGN_IN)) {
      const { code, out } = await asAssistant(["cat", `${OLD_HOME}/${file}`]);
      const kept = code === 0 && only(parts, out);
      if (kept) await asHelper('mkdir -p "$(dirname "$1")" && { [ -e "$1" ] || cat > "$1"; }', `${HELPER_HOME}/${file}`, Buffer.from(JSON.stringify(kept)));
    }
  }
  const { code } = await asAssistant(["sh", "-c", 'cd "$1" 2>/dev/null && rm -rf .claude .claude.json* .codex; shift; rm -rf "$@"', "sh", OLD_HOME, ...OLD_PACKS, `${OLD_PROGRAMS}/bin/claude`, `${OLD_PROGRAMS}/bin/codex`]);
  if (isNew && code === 0) await asHelper(`: > ${MOVED}`);
}

/** Whenever their computer has started. The programs from before that are gone, and what they put aside for a moment can hold what was said. */
export async function settleHelpers(): Promise<void> {
  const started = (await boxState(ASSISTANT))?.startedAt ?? 0;
  await asHelper(`mkdir -p ${HELPER_TEMP} && find ${HELPER_TEMP} -mindepth 1 -maxdepth 1 ! -newerct @${started / 1000} -exec rm -rf {} +`);
  await moveIn();
}

// ---- the folder they share ----------------------------------------------------------------------------------------

/**
 * Some programs choose the rights of their files themselves, and what is older
 * than this belongs to the assistant alone. Only the owner of a file can change
 * that, so it is run as both. It goes by what it has opened and never by a path:
 * the other one could put a link in its place a moment later.
 */
const SHARE = `
import os, stat, sys
top, group, me = sys.argv[1], int(sys.argv[2]), os.getuid()
def share(at, was):
    mode = stat.S_IMODE(was.st_mode)
    want = mode | (mode & 0o700) >> 3 | (stat.S_ISGID if stat.S_ISDIR(was.st_mode) else 0)
    if was.st_uid != me or (was.st_gid, mode) == (group, want): return
    if was.st_gid != group: os.fchown(at, -1, group)
    os.fchmod(at, want)
for _, _, files, folder in os.fwalk(top):
    try: share(folder, os.fstat(folder))
    except OSError: pass
    for name in files:
        try:
            was = os.lstat(name, dir_fd=folder)
            if was.st_uid != me or not stat.S_ISREG(was.st_mode): continue
            at = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
        except OSError: continue
        try:
            now = os.fstat(at)
            if stat.S_ISREG(now.st_mode): share(at, now)
        except OSError: pass
        finally: os.close(at)
`;

/** So that each of them can work on what the other one made. */
export async function shareWorkspace(): Promise<void> {
  await Promise.all([ASSISTANT_USER, HELPER_USER].map((id) =>
    runInBox(ASSISTANT, ["python3", "-I", "-c", SHARE, HELPER_WORKSPACE, String(SHARED_GROUP)], { user: userOf(id), signal: AbortSignal.timeout(60_000) }).catch(() => {})));
}
