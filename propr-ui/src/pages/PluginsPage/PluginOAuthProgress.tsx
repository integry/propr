import { buttonClass } from './pluginUi';
import type { PluginOAuthAttempt } from './pluginOAuthUi';

export function PluginOAuthProgress({ attempt, onRefresh }: { attempt: PluginOAuthAttempt; onRefresh: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <p role="status" className="min-w-0 text-slate-700">
        {attempt.checked === 'unchecked' && (attempt.fallbackUrl ? 'Use the link to open the provider’s sign-in page.' : 'Continue in the provider’s sign-in tab.')}
        {attempt.checked === 'checked' && 'The saved connection status has been checked. See the provider tab for the sign-in result.'}
        {attempt.checked === 'unavailable' && 'The saved connection status could not be checked. Try again.'}
        {attempt.reconnect && ' An existing connection can still show Connected even if a new sign-in did not complete.'}
      </p>
      {attempt.fallbackUrl && (
        <a className={buttonClass} href={attempt.fallbackUrl} target="_blank" rel="noopener noreferrer">Open provider sign-in</a>
      )}
      <button type="button" className={buttonClass} onClick={onRefresh}>Check connection</button>
    </div>
  );
}
