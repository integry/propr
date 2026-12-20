/** Errors and start options of the agent login session manager. */

export class AgentLoginConflictError extends Error {
  readonly code = 'login_active';
  constructor(readonly startedAt?: string, readonly takeoverToken?: string) {
    super(takeoverToken
      ? 'A login for this agent is already open, in another window or tab. Take it over to cancel that one and start here.'
      : 'The previous login has not finished cleanup. Check the runtime and try again.');
    this.name = 'AgentLoginConflictError';
  }
}

export interface AgentLoginStartControl {
  /** Confirm the specific login presented by the conflict response, never a later one. */
  takeOver?: boolean;
  takeoverToken?: string;
}

export class AgentLoginSessionNotFoundError extends Error {
  constructor() {
    super('Agent login session not found');
    this.name = 'AgentLoginSessionNotFoundError';
  }
}
