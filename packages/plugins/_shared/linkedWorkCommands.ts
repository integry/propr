import { PluginSdkError, type PluginContext } from '@propr/shared';

/** A target resolved by the adapter from an installation-owned mapping, never a message argument. */
export interface LinkedWorkTarget { repository: string; kind: 'issue' | 'pull_request'; number: number }
export interface LinkedWorkGrants { allowStatus: boolean; allowFollowup: boolean }
export interface LinkedWorkResult { outcome: 'status' | 'followup' | 'refused' | 'help' | 'duplicate'; text: string }
const help = 'In a linked thread or ticket, address ProPR with “status” or with the instructions to add to that work.';
export const LINKED_WORK_HELP = help;
const refusal = (text: string): LinkedWorkResult => ({ outcome: 'refused', text });

/** The entire allowlist: never split a shell command or pass arguments through to the CLI. */
export function classifyLinkedCommand(input: string): 'status' | 'help' | 'unsupported' | 'followup' {
  const body = input.trim();
  const query = body.toLowerCase().replace(/[?!.]+$/, '').trim().replace(/\s+/g, ' ');
  if (!body || body === '?' || query === 'help') return 'help';
  if (/^(?:status|(?:what(?:'s| is) (?:the |its )?|check (?:the )?)status|status update|any updates?)$/.test(query)) return 'status';
  // Syntactic commands need an explicit implementation; nested GitHub slash commands are not instructions.
  if (body.length > 4_000 || /(?:^|\n)\s*\//.test(body) || /^(?:[>!$`]|--|(?:propr(?:-cli)?|task|pr|goal|repo|runner|deploy|config|stop|cancel|delete|status|help|start|followup)(?:[\s!?.]|$))/i.test(body)) return 'unsupported';
  return 'followup';
}

/** Resolve permissions at execution, before reading task state or handing off any prose. All responses are safe fixed copy (no titles, prompts, logs or provider data). */
export async function runLinkedWorkCommand(ctx: PluginContext, target: LinkedWorkTarget, input: string, sourceId: string, grants: LinkedWorkGrants): Promise<LinkedWorkResult> {
  const command = classifyLinkedCommand(input);
  if (!grants.allowStatus && !grants.allowFollowup) return refusal('You do not have permission to request work or status here.');
  if (command === 'help') return { outcome: 'help', text: help };
  if (command === 'unsupported') return refusal('Unsupported ProPR command. Ask for “status”, or send plain follow-up instructions.');
  const { repository, kind, number } = target;
  try {
    if (command === 'status') {
      if (!grants.allowStatus) return refusal('You do not have permission to read work status here.');
      const { state } = await ctx.propr.getLinkedWork(repository, kind, number);
      if (state === 'ambiguous') return refusal('More than one task matches. Open ProPR to choose the task.');
      if (state === 'none') return { outcome: 'status', text: 'No linked ProPR task was found.' };
      const labels = { open: 'open', closed: 'closed', queued: 'queued', active: 'in progress', completed: 'completed', failed: 'failed', cancelled: 'cancelled' };
      return { outcome: 'status', text: `Linked work is ${labels[state]}.` };
    }
    if (!grants.allowFollowup) return refusal('You do not have permission to add instructions here.');
    const { state } = await ctx.propr.followUpLinkedWork(repository, kind, number, input.trim(), sourceId);
    if (state === 'queued') return { outcome: 'followup', text: 'Follow-up queued for the linked work.' };
    if (state === 'recorded') return { outcome: 'followup', text: 'Instructions recorded for the linked work.' };
    if (state === 'duplicate') return { outcome: 'duplicate', text: 'This follow-up was already received.' };
    if (state === 'unknown') return refusal('ProPR could not confirm submission. Check the linked work before retrying.');
    return refusal(state === 'ambiguous' ? 'More than one task matches. Open ProPR to choose the task.' : 'No eligible linked work was found. Nothing was started.');
  } catch (error) {
    if (error instanceof PluginSdkError && ['permission_denied', 'repository_not_allowed', 'not_found'].includes(error.code)) return refusal('The linked work is unavailable or this plugin does not have access.');
    throw error;
  }
}
