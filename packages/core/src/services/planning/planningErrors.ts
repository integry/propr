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
