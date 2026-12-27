/** Only controlled diagnostics can enter a tool response. Never wrap an upstream exception. */
export class ToolError extends Error {}
