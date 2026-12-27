import { runExec } from "@/lib/docker";
import { json } from "@/lib/platform/api";
import { redactOutput, serviceCommand, serviceSecrets } from "../access";
import { runConsoleCommand } from "@/lib/console-exec";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Run a single command inside a Dokploy-managed service's container and return
 * its captured output: { stdout, stderr, exitCode, truncated }.
 *
 * Non-interactive (one command per request) by design: Next 16 route handlers
 * have no WebSocket upgrade path and the dashboard ships as a standalone
 * `next start` server (no custom Node server to attach a socket to), so a real
 * PTY over WS isn't available without changing the deploy model. The
 * command-runner still delivers the core value — running commands inside the
 * container — and the ConsoleTab renders it as a terminal.
 */
export async function POST(request: Request) {
  const access = await serviceCommand(request);
  if (access instanceof Response) return access;
  const { app, body, allowed } = access;
  const command = body.command;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
    return json({ error: "Invalid command." }, 400);
  }

  try {
    const secrets = serviceSecrets(request, allowed, app);
    const result = await runConsoleCommand(command, (argv) => runExec(app, argv, {
      onSecrets: (values) => secrets.push(...values),
    }));
    if (!result) return json({ error: "Container is not running." }, 409);
    const redact = redactOutput(secrets);
    return json({
      stdout: redact(result.stdout),
      stderr: redact(result.stderr),
      exitCode: result.exitCode,
      truncated: result.truncated,
      shellMissing: result.shellMissing,
      notice: result.notice,
      // A shell startup failure can contain the daemon's request and environment.
      details: result.shellMissing ? "This image could not start sh. Tried direct execution where possible." : undefined,
    });
  } catch {
    return json({ error: "Could not run this command. Check the container and try again." }, 503);
  }
}
