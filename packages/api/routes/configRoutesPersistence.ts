import { ConfigRouteError, type ConfigLockContext } from './configHelpers.js';

interface SaveThenPublishConfigUpdateOptions {
  save: () => Promise<unknown>;
  publish: () => Promise<void>;
  lock?: ConfigLockContext;
  publicationContext: string;
  committedErrorMessage: string;
  successBody: Record<string, unknown>;
}

type CommittedConfigUpdateOptions = Omit<SaveThenPublishConfigUpdateOptions, 'save'>;

export async function publishCommittedConfigUpdate({
  publish,
  lock,
  publicationContext,
  committedErrorMessage,
  successBody
}: CommittedConfigUpdateOptions): Promise<{ status: number; body: Record<string, unknown> }> {
  // Record durability before any post-commit work, including lock checks.
  lock?.markCommitted();
  try {
    await publish();
  } catch (error) {
    console.error('Post-commit configuration publication failed:', {
      operation: publicationContext,
      committed: true,
    }, error);
    return { status: 500, body: { error: committedErrorMessage, committed: true } };
  }
  return { status: 200, body: successBody };
}

export async function saveThenPublishConfigUpdate({
  save,
  ...committed
}: SaveThenPublishConfigUpdateOptions): Promise<{ status: number; body: Record<string, unknown> }> {
  await committed.lock?.assertLockHeld();
  const saveResult = await save();
  if (saveResult === false) {
    throw new ConfigRouteError(500, {
      error: 'Configuration update was not persisted. No update notification was published.'
    });
  }
  return publishCommittedConfigUpdate(committed);
}
