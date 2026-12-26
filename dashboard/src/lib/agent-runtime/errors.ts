/** Only these fixed, value-free messages may cross the API boundary. */
export class AgentError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413, message: string) {
    super(message);
  }
}

export function conflict(): never {
  throw new AgentError(409, "The approval is no longer valid. Refresh the session and review a new plan.");
}

export function forbidden(): never {
  throw new AgentError(403, "Access denied.");
}
