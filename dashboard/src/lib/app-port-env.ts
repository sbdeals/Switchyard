import { parseVariables, type VariableEntry } from "./shared-variables.ts";

function portMarker(port: number): string {
  return `# Switchyard-provided PORT (managed:${port})`;
}

function removePortMarkers(text: string, assignments: VariableEntry[]): string {
  for (const assignment of [...assignments].reverse()) {
    const suffix = text.slice(assignment.valueEnd, assignment.end);
    if (!/^# Switchyard-provided PORT \(managed:\d+\)$/.test(suffix.trim())) continue;
    text = text.slice(0, assignment.valueEnd)
      + suffix.replace(/# Switchyard-provided PORT \(managed:\d+\)/, "")
      + text.slice(assignment.end);
  }
  return text;
}

/** An explicit row edit transfers ownership to the user, even at the same value. */
export function removeManagedAppPortMarker(env: string): string {
  return removePortMarkers(env, parseVariables(env).filter(({ key }) => key === "PORT"));
}

function managedAssignment(env: string, assignments: VariableEntry[]) {
  if (assignments.length !== 1) return undefined;
  const assignment = assignments[0]!;
  // Compare the original literal as well as the comment. Editing the value,
  // replacing it with a shared reference, or adding a duplicate ends ownership.
  const literal = env.slice(assignment.valueStart, assignment.valueEnd);
  if (!/^[1-9]\d{0,4}$/.test(literal)) return undefined;
  const port = Number(literal);
  if (port > 65535 || env.slice(assignment.valueEnd, assignment.end).trim() !== portMarker(port)) {
    return undefined;
  }
  return { assignment, port };
}

/** Only a single, unchanged Switchyard-provided PORT follows domain changes. */
export function managedAppPort(env: string | null | undefined): number | undefined {
  const text = env ?? "";
  return managedAssignment(text, parseVariables(text).filter(({ key }) => key === "PORT"))?.port;
}

/** Image providers own their defaults. Remove only a still-managed repo PORT. */
export function withoutManagedAppPort(env: string): string {
  const managed = managedAssignment(env, parseVariables(env).filter(({ key }) => key === "PORT"));
  return managed ? env.slice(0, managed.assignment.start) + env.slice(managed.assignment.end) : env;
}

/** Inject or synchronize PORT without ever replacing a user-owned assignment. */
export function withManagedAppPort(env: string | null | undefined, port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Port must be a whole number between 1 and 65535.");
  }
  const text = env ?? "";
  const assignments = parseVariables(text).filter(({ key }) => key === "PORT");
  if (assignments.length) {
    const managed = managedAssignment(text, assignments);
    // Remove stale provenance so changing back to an old value cannot silently
    // make a user-owned PORT managed again on a future domain edit.
    if (!managed) return removePortMarkers(text, assignments);
    if (managed.port === port) return text;
    const { assignment } = managed;
    const suffix = text.slice(assignment.valueEnd, assignment.end)
      .replace(portMarker(managed.port), portMarker(port));
    return text.slice(0, assignment.valueStart) + port + suffix + text.slice(assignment.end);
  }

  const newline = text.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const hasEnding = /[\r\n]$/.test(text);
  const separator = text && !hasEnding ? newline : "";
  return `${text}${separator}PORT=${port} ${portMarker(port)}${hasEnding ? newline : ""}`;
}
