/**
 * Error classes for the planning service.
 */

export class BranchNotFoundError extends Error {
  constructor(branch: string) {
    super(`Branch '${branch}' not found`);
    this.name = 'BranchNotFoundError';
  }
}

export class PlanningFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanningFailedError';
  }
}

/** Fixed import feedback safe to expose in the draft and its trace. */
export class PlanImportInputError extends PlanningFailedError {
  constructor(reason: 'no-items' | 'attachments' | 'size') {
    super({
      'no-items': 'No recognizable work items were found. Paste or upload a plan with clearly separated work items.',
      attachments: 'The plan source could not be read. Remove images and reattach any missing text files.',
      size: 'The plan source exceeds the selected model’s input limit. Shorten the source or select a model with a larger context window.',
    }[reason]);
    this.name = 'PlanImportInputError';
  }
}

/** Only fixed, path-free messages from this class may be shown to draft owners. */
export class PlannerTextSourceError extends PlanningFailedError {
  constructor(reason: 'unreadable' | 'partial' | 'size') {
    super({
      unreadable: 'A text attachment could not be read. Remove it and attach a UTF-8 copy before generating.',
      partial: 'A text attachment was truncated by an earlier upload. Remove it and reattach the complete source before generating.',
      size: 'Text attachments exceed the selected context budget. Shorten them or increase the context size before generating.',
    }[reason]);
    this.name = 'PlannerTextSourceError';
  }
}

/** Error code of a run refused before launch because no listed runner can run it (`AgentRuntimeCapabilityError`). */
export const AGENT_RUN_REFUSED_CODE = 'AGENT_RUNTIME_CAPABILITY_UNSUPPORTED';

/**
 * A planning run refused before launch: no runner the agent lists can run it (for example only a
 * remote runner, where plan generation needs the workspace on the instance). Its message names the
 * runners and why, and is shown to the plan's owner: it carries no paths, hosts or credentials.
 */
export class PlanRunRefusedError extends PlanningFailedError {
  constructor(message: string) {
    super(message);
    this.name = 'PlanRunRefusedError';
  }
}
