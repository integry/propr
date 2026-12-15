/** Errors and start options of the agent login session manager. */

export class AgentLoginConflictError extends Error {
  readonly code = 'login_active';
  /** When the open login started (ISO), so the dialog can say which one it is. */
  readonly startedAt?: string;
  constructor(startedAt?: string) {
    super('A login for this agent is already open, in another window or tab. Take it over to cancel that one and start here.');
    this.name = 'AgentLoginConflictError';
    if (startedAt) this.startedAt = startedAt;
  }
}

/** Options of `AgentLoginSessionManager.start` besides the provider's login options. */
export interface AgentLoginStartControl {
  /** Cancel a login already open for the same credential directory, then start this one. */
  takeOver?: boolean;
}

export class AgentLoginSessionNotFoundError extends Error {
  constructor() {
    super('Agent login session not found');
    this.name = 'AgentLoginSessionNotFoundError';
  }
}
