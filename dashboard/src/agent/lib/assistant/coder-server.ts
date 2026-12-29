/**
 * Some Docker hosts cannot nest Codex's Linux sandbox. Keep the signed-in process
 * read-only with no execution environment. Only the disposable worker gets commands,
 * in a container that has the approved folder, no account and no other job folders.
 */
import type { BoxInput, Ran } from "../containers";
import type { Heard } from "./coder-lines";
import type { CoderWorker } from "./coder-worker";

interface Job {
  worker: CoderWorker;
  text: string;
  model?: string;
  session: string | null;
  signal: AbortSignal;
  progress: (what: string) => void;
  remember: (session: string) => void;
}

const operation = (name: string, field: string, description: string) => ({
  type: "function", name, description, deferLoading: false,
  inputSchema: { type: "object", properties: { [field]: { type: "string" } }, required: [field], additionalProperties: false },
});

const operations = (connection: string) => [
  operation("run_command", "cmd", "Run a shell command in the job directory in an isolated container. " + connection + " Returns its exit code and output."),
  operation("edit_files", "patch", "Edit files in the job directory. Send one full patch from *** Begin Patch to *** End Patch. Use *** Add File: name and prefix each new line with +, or use *** Update File: name and @@ hunks."),
];

export function serverWords(url?: string): string[] {
  // app-server does not load the CLI's named profiles. No credential appears in these arguments.
  const settings = [
    'web_search="disabled"', "features.shell_tool=false", "features.apps=false", "features.multi_agent=false",
    "features.plugins=false", "features.hooks=false", "features.memories=false", "project_doc_max_bytes=0",
  ];
  if (url) settings.push('model_provider="switchyard"', 'model_providers.switchyard={name="Switchyard",base_url=' + JSON.stringify(url) + ',wire_api="responses",env_key="SWITCHYARD_KEY"}');
  return ["codex", "app-server", "--listen", "stdio://", ...settings.flatMap((setting) => ["-c", setting])];
}

interface Message {
  id?: string | number;
  method?: string;
  error?: { message?: string };
  result?: {
    thread?: { id?: string };
    model?: string;
    modelProvider?: string;
    sandbox?: { type?: string; networkAccess?: boolean };
    config?: { mcp_servers?: Record<string, { enabled?: boolean }> };
  };
  params?: {
    threadId?: string;
    tool?: string;
    arguments?: { cmd?: string; patch?: string };
    item?: { type: string; text?: string; phase?: string };
    turn?: { status?: string; error?: { message?: string } };
  };
}

export function coderServer({ worker, signal, text, model, session, progress, remember }: Job) {
  const connection = worker.internet ? "Use the HTTP or HTTPS proxy for public web access. The home network is closed." : "No internet access.";
  const tools = operations(connection);
  const heard: Heard = {};
  let send: Parameters<BoxInput>[0];
  let closed = false;
  let pending = Promise.resolve();
  let lastFailed = false;
  const write = (data: object) => { if (!closed && !signal.aborted) send(JSON.stringify(data)); };
  const done = (problem?: string) => {
    if (closed) return;
    if (problem) heard.problem = problem;
    closed = true;
    send(null);
  };
  const run = async (id: string | number, params: NonNullable<Message["params"]>) => {
    if (closed || signal.aborted) return;
    const patch = params.tool === "edit_files";
    const input = patch ? params.arguments?.patch : params.arguments?.cmd;
    if (typeof input !== "string" || !input.trim() || input.includes("\0")) {
      write({ id, result: { success: false, contentItems: [{ type: "inputText", text: "Supply the complete command or patch." }] } });
      return;
    }
    progress(patch ? "Editing files" : "Running a command in the work folder");
    const { code, out, err } = await worker.run(patch
      ? { command: ["/usr/local/bin/apply_patch"], input: Buffer.from(input) }
      : { command: ["/bin/sh", "-c", input] });
    lastFailed = code !== 0;
    if (patch) heard.patchFailed = lastFailed;
    const output = ("Exit code: " + code + "\n" + out + err).slice(0, 24_000);
    write({ id, result: { success: !lastFailed, contentItems: [{ type: "inputText", text: output }] } });
  };
  const onInput: BoxInput = (input) => {
    send = input;
    write({ id: 1, method: "initialize", params: { clientInfo: { name: "switchyard", version: "1.0" }, capabilities: { experimentalApi: true } } });
  };
  function onLine(line: string) {
    if (closed || signal.aborted) return;
    try {
      const { id, method, params, result, error } = JSON.parse(line) as Message;
      if (error) return done(error.message || "Codex couldn't start.");
      if (!method) {
        if (id === 1) {
          write({ method: "initialized", params: {} });
          write({ id: 2, method: "config/read", params: { includeLayers: false } });
        } else if (id === 2) {
          if (!result?.config || Object.values(result.config.mcp_servers ?? {}).some((s) => s.enabled !== false)) return done("Codex needs a configuration without other tool servers for this job.");
          write({ id: 3, method: session ? "thread/resume" : "thread/start", params: {
            sandbox: "read-only",
            ...(model ? { model, modelProvider: "switchyard", allowProviderModelFallback: false } : {}),
            ...(session ? { threadId: session } : { environments: [], dynamicTools: tools }),
          } });
        } else if (id === 3) {
          if (!result?.thread?.id || result.sandbox?.type !== "readOnly" || result.sandbox.networkAccess ||
            (model && (result.model !== model || result.modelProvider !== "switchyard"))) return done("Codex returned an unexpected model or permissions.");
          heard.session = result.thread.id;
          remember(heard.session);
          write({ id: 4, method: "turn/start", params: {
            threadId: heard.session, environments: [],
            input: [{ type: "text", text: text + "\n\nUse the supplied edit_files and run_command tools in the isolated job directory. " + connection + " Use $TMPDIR for temporary files." }],
          } });
        }
      } else if (id != null) {
        // Never answer permission requests for the client or run anything on the dashboard.
        if (method !== "item/tool/call" || !params || !heard.session || params.threadId !== heard.session ||
          !tools.some(({ name }) => name === params.tool)) return done("Codex requested an operation outside the work folder.");
        pending = pending.then(() => run(id, params)).catch(() => done("The isolated command could not run."));
      } else if (params?.threadId && params.threadId === heard.session) {
        if (method === "item/completed" && params.item?.type === "agentMessage" && params.item.phase !== "commentary") heard.said = params.item.text;
        if (method === "turn/completed") {
          if (params.turn?.status !== "completed") return done(params.turn?.error?.message || "Codex stopped before finishing.");
          done(lastFailed ? "The last command in the work folder failed." : undefined);
        }
      }
    } catch { done("Codex returned an unreadable response."); }
  }
  async function finish(ran: Ran) {
    await pending;
    if (!closed && !heard.problem) heard.problem = ran.err.trim().split("\n").at(-1)?.slice(0, 400) || "Codex ended without a result.";
    return { ran, heard };
  }
  return { onInput, onLine, finish };
}
