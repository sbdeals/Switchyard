/**
 * What happens in the assistant's computer before its engine (Hermes) starts.
 *
 * Its keys come out of a file that only it can read: what the box itself has in
 * its environment, Docker hands to every program in there, a helper's as well.
 *
 * Its database can only be tidied up now, because nobody else may write it anew
 * while the engine runs. Whoever is still noted as "answering here" died with the
 * last start, and would keep the conversation blocked for five minutes.
 *
 * When a conversation is deleted, the engine keeps the last words of each answer,
 * in case somebody sends exactly the same question again, and a note that it is
 * deleted. All the rest stays in the gaps of the database, in the search index, in
 * the lists of its helpers' tasks, in the logs, and in the files where its tools
 * put long outputs and their results.
 * Such a file may only stay when another conversation names it. The notes go last:
 * they say that there is something to do.
 */
const TIDY_UP = `
import glob, os, shutil, sqlite3
if os.path.exists("/opt/data/state.db"):
    db = sqlite3.connect("/opt/data/state.db", timeout=10, isolation_level=None)
    db.execute("DELETE FROM session_turn_leases")
    note = "gateway.terminal_admission.v1."
    deleted = [key[len(note):] for (key,) in db.execute("SELECT key FROM state_meta WHERE key GLOB ?", (note + "*",))]
    if deleted:
        for log in glob.glob("/opt/data/logs/*.log*"):
            os.remove(log)
        for place in ("cache/delegation/live", "cache/exec", "cache/images", "cache/scratch", "cache/terminal", "cache/terminal-output",
                      "logs/process-output", "logs/process-results", "subagents/dispatch_receipts", "subagents/effect_fences"):
            for one in glob.glob(f"/opt/data/{place}/*"):
                if not db.execute("SELECT 1 FROM messages WHERE instr(content, ?)", (os.path.basename(one).split(".")[0],)).fetchone():
                    (shutil.rmtree if os.path.isdir(one) and not os.path.islink(one) else os.remove)(one)
        db.execute("BEGIN")
        for one in deleted:
            db.execute("DELETE FROM state_meta WHERE key IN (?, ?)", ("gateway.admission.result.v1." + one, "gateway.steer_evidence.v1." + one))
            db.execute("DELETE FROM state_meta WHERE key GLOB 'gateway.terminal_identity.v1.*' AND value = json_quote(?)", (one,))
        db.execute("DELETE FROM state_meta WHERE key GLOB 'gateway.terminal_worker.v1.*'")
        db.execute("DELETE FROM async_delegations WHERE parent_session_id NOT IN (SELECT id FROM sessions)")
        db.execute("DELETE FROM resumable_subagents WHERE json_array_length(record_json, '$.owners') > 0 AND NOT EXISTS (SELECT 1 FROM json_each(record_json, '$.owners') JOIN sessions ON sessions.id = value)")
        db.execute("COMMIT")
        for index in ("messages_fts", "messages_fts_trigram"):
            db.execute(f"INSERT INTO {index} ({index}) VALUES ('optimize')")
        db.execute("VACUUM")
        db.execute("DELETE FROM state_meta WHERE key GLOB ?", (note + "*",))
    db.close()
`;

export const START = [
  "umask 002", // What it makes in the workspace is for its helpers, too.
  "set -a; . /etc/hermes/start.env; set +a",
  // Its /tmp is small. Without this it starts as well.
  `SQLITE_TMPDIR=/opt/data python3 - <<'END' || true${TIDY_UP}END`,
  `exec /opt/hermes/docker/entrypoint-dispatch.sh "$@"`,
].join("\n");
