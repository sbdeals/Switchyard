/**
 * First literal TCP port exposed by the final stage (including named-stage inheritance).
 * As in resolveAppPort, only 80 and 443 are for web pages below 1024, unless there's nothing else.
 */
export function parseDockerfileExposedPort(text: string): number | undefined {
  const stages = new Map<string, number[]>();
  let ports: number[] = [];
  let stageName: string | undefined;
  let escape = "\\";
  const directive = /^\s*#\s*escape\s*=\s*([\\`])\s*$/im.exec(text);
  if (directive) escape = directive[1]!;
  const lines: string[] = [];
  let pending = "";
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (heredocs.length) {
      const current = heredocs[0]!;
      if ((current.stripTabs ? line.replace(/^\t+/, "") : line) === current.delimiter) heredocs.shift();
      continue;
    }
    if (/^\s*#/.test(line)) continue;
    const trimmed = line.trimEnd();
    if (trimmed.endsWith(escape)) {
      pending += trimmed.slice(0, -1) + " ";
    } else {
      const instruction = pending + line;
      lines.push(instruction);
      // Embedded shell/COPY heredocs can contain apparent FROM or EXPOSE lines.
      // They are file contents, not Dockerfile instructions.
      if (/^\s*(?:RUN|COPY)\s/i.test(instruction)) {
        for (const match of instruction.matchAll(/<<(-?)(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/g)) {
          heredocs.push({ delimiter: (match[2] ?? match[3] ?? match[4])!, stripTabs: match[1] === "-" });
        }
      }
      pending = "";
    }
  }
  for (const line of lines) {
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line);
    if (from) {
      if (stageName) stages.set(stageName.toLowerCase(), [...ports]);
      ports = [...(stages.get(from[1]!.toLowerCase()) ?? [])];
      stageName = from[2];
      continue;
    }
    const expose = /^\s*EXPOSE\s+(.+)$/i.exec(line);
    if (!expose) continue;
    for (const token of expose[1]!.trim().split(/\s+/)) {
      const match = /^(\d+)(?:\/tcp)?$/i.exec(token);
      const port = match ? Number(match[1]) : 0;
      if (port > 0 && port <= 65535 && !ports.includes(port)) ports.push(port);
    }
  }
  return ports.find((port) => port === 80 || port === 443 || port >= 1024) ?? ports[0];
}
