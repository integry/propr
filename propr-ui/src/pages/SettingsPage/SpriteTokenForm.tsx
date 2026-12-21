import { useState } from 'react';
import { saveSpriteToken, type InstanceSprites } from '../../api/instanceSpritesApi';
import SecretInput from './SecretInput';

export default function SpriteTokenForm({ source, fallbackChanged, listUnavailable, reload }: {
  source?: InstanceSprites['tokenSource']; fallbackChanged?: 'changed' | 'removed'; listUnavailable: boolean; reload: () => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  async function save(token: string | null) {
    setBusy(true); setNotice(''); setError(''); setValue('');
    try {
      const result = await saveSpriteToken(token);
      const details = [result.organization, result.free === undefined ? undefined : `${result.free} free Sprite slots`].filter(Boolean).join(' · ');
      setNotice((token ? 'Saved for new runs and logins.' : fallbackChanged ? 'Environment token verified for new runs and logins.' : 'Saved token cleared.') + (details ? ' ' + details : ''));
      await reload();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not change the token.'); }
    finally { setBusy(false); }
  }
  return <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (!busy && value.trim()) void save(value.trim()); }}>
    <label htmlFor="instance-sprite-token" className="font-medium">Sprites access token</label>
    <p>{source === 'settings' ? 'Using the token saved in Settings.' : source === 'environment' ? 'Using the environment token.' : 'Connect a token to the built-in Sprites runner.'} <a className="text-teal-700 underline" href="https://fly.io/dashboard/personal/sprites/tokens" target="_blank" rel="noreferrer">Get a Sprites token</a></p>
    <SecretInput id="instance-sprite-token" label="Sprites token" value={value} onChange={setValue} maxLength={16384} className="rounded border px-3 py-2" placeholder="Paste a token for this organization" />
    <div className="flex gap-3">
      <button className="rounded border px-3 py-2 disabled:opacity-50" type="submit" disabled={busy || !value.trim()}>{source === 'settings' ? 'Replace token' : 'Connect token'}</button>
      {(source === 'settings' || listUnavailable || fallbackChanged === 'changed') &&
        <button className="rounded border px-3 py-2" disabled={busy} type="button" onClick={() => void save(null)}>
          {fallbackChanged ? 'Verify environment token' : 'Clear saved token'}
        </button>}
    </div>
    <p>A saved token takes priority over the environment. Keep the old token valid until existing runs finish cleanup. Clearing restores the environment fallback, if configured. Without a fallback, drain jobs and remove idle Sprites before clearing.</p>
    {notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}
    {fallbackChanged && <p role="alert">{fallbackChanged === 'changed' ? 'The environment token changed. Verify it for the same organization or connect another token before running agents on Sprites.' : 'The environment token was removed. Restore it or connect a token for the same organization.'}</p>}
  </form>;
}
