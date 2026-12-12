import { RelativeTime } from '../components/ui/RelativeTime';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { History, Trash2, UserPlus } from 'lucide-react';
import { PageHeading } from '../components/ui/PageHeading';
import {
  addInstanceMember,
  claimBootstrapAdmin,
  getInstanceMembers,
  getInstanceRoleAudit,
  removeInstanceMember,
  updateInstanceMemberRole
} from '../api/instanceMembersApi';
import { addToTriggerWhitelist, getTriggerWhitelist, isLoginInWhitelist, removeFromTriggerWhitelist } from '../api/triggerWhitelistApi';
import type {
  InstanceMember,
  InstanceMembersResponse,
  InstanceRole,
  InstanceRoleAuditEntry
} from '../api/proprTypes';
import { useCurrentUser, useRefreshCurrentUser } from '../contexts/AuthContext';
import { useDemoMode } from '../contexts/DemoModeContext';
import { ListSkeleton } from '../components/ui/Skeleton';
import { useDocumentTitle } from '../hooks/useDocumentTitle';

const EMPTY_RESPONSE: InstanceMembersResponse = {
  members: [],
  bootstrapAdmins: []
};

function auditDescription(entry: InstanceRoleAuditEntry): string {
  if (entry.action === 'admin_claimed') return 'stored an administrator role for';
  if (entry.action === 'member_added') return `added ${entry.newRole ?? 'a role'} for`;
  if (entry.action === 'member_removed') return `removed ${entry.previousRole ?? 'the role'} from`;
  if (entry.action === 'role_changed') {
    return `changed ${entry.previousRole ?? 'the role'} to ${entry.newRole ?? 'unassigned'} for`;
  }
  return `${entry.action.replace(/_/g, ' ')} for`;
}

interface WhitelistOffer {
  action: 'add' | 'remove';
  username: string;
}

type CollectionState = 'refreshing' | 'loading' | 'error' | 'empty' | 'ready';

function getCollectionState(loading: boolean, itemCount: number, error: string): CollectionState {
  if (loading) return itemCount > 0 ? 'refreshing' : 'loading';
  if (error && itemCount === 0) return 'error';
  return itemCount === 0 ? 'empty' : 'ready';
}

const DemoReadOnlyNotice: React.FC = () => useDemoMode().isDemoMode ? <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 sm:px-6">Demo mode is read-only. Access can be inspected but not changed.</p> : null;

const AccessManagementPage: React.FC = () => {
  useDocumentTitle('Access');
  const currentUser = useCurrentUser();
  const refreshCurrentUser = useRefreshCurrentUser();
  const { isDemoMode } = useDemoMode();
  const [data, setData] = useState<InstanceMembersResponse>(EMPTY_RESPONSE);
  const [auditEntries, setAuditEntries] = useState<InstanceRoleAuditEntry[]>([]);
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<InstanceRole>('member');
  const [loading, setLoading] = useState(true);
  const [auditLoading, setAuditLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [auditError, setAuditError] = useState('');
  const [triggerWhitelist, setTriggerWhitelist] = useState<string[] | null>(null);
  const [whitelistNotice, setWhitelistNotice] = useState('');
  const [whitelistOffer, setWhitelistOffer] = useState<WhitelistOffer | null>(null);
  const membersRequestIdRef = useRef(0);
  const auditRequestIdRef = useRef(0);

  const loadMembers = useCallback(async () => {
    const requestId = ++membersRequestIdRef.current;
    setLoading(true);
    setError('');
    try {
      const response = await getInstanceMembers();
      if (requestId === membersRequestIdRef.current) setData(response);
    } catch (loadError) {
      if (requestId === membersRequestIdRef.current) {
        setError(loadError instanceof Error ? loadError.message : 'Failed to load instance roles');
      }
    } finally {
      if (requestId === membersRequestIdRef.current) setLoading(false);
    }
  }, []);

  const loadAudit = useCallback(async () => {
    const requestId = ++auditRequestIdRef.current;
    setAuditLoading(true);
    setAuditError('');
    try {
      const response = await getInstanceRoleAudit();
      if (requestId === auditRequestIdRef.current) setAuditEntries(response);
    } catch (loadError) {
      if (requestId === auditRequestIdRef.current) {
        setAuditError(loadError instanceof Error ? loadError.message : 'Failed to load role audit');
      }
    } finally {
      if (requestId === auditRequestIdRef.current) setAuditLoading(false);
    }
  }, []);

  // The trigger whitelist is optional context: when it cannot be read, no whitelist offers are made.
  const loadTriggerWhitelist = useCallback(async (): Promise<string[] | null> => {
    try {
      const whitelist = await getTriggerWhitelist();
      setTriggerWhitelist(whitelist);
      return whitelist;
    } catch {
      setTriggerWhitelist(null);
      return null;
    }
  }, []);

  useEffect(() => {
    void loadMembers();
    void loadAudit();
    void loadTriggerWhitelist();
    return () => {
      membersRequestIdRef.current += 1;
      auditRequestIdRef.current += 1;
    };
  }, [loadAudit, loadMembers, loadTriggerWhitelist]);

  const runMutation = async (mutation: () => Promise<unknown>, afterSuccess?: () => Promise<void>): Promise<boolean> => {
    setSaving(true);
    setError('');
    setWhitelistNotice('');
    try {
      await mutation();
      await refreshCurrentUser();
      await Promise.all([loadMembers(), loadAudit()]);
      await afterSuccess?.();
      return true;
    } catch (mutationError) {
      setError(mutationError instanceof Error ? mutationError.message : 'Role update failed');
      return false;
    } finally {
      setSaving(false);
    }
  };

  // An empty whitelist lets every GitHub user trigger ProPR, so adding the first entry would lock
  // everyone else out and removing the last one would open access; neither is offered here.
  const offerWhitelistChange = async (action: WhitelistOffer['action'], githubUsername: string) => {
    const whitelist = await loadTriggerWhitelist();
    if (!whitelist) {
      setWhitelistNotice('Instance role updated. Trigger access could not be checked. Review the trigger whitelist in Settings.');
      return;
    }
    if (whitelist.length === 0) {
      setWhitelistNotice('Instance role updated. The trigger whitelist is empty, so every GitHub user can still trigger ProPR.');
      return;
    }
    const listed = isLoginInWhitelist(whitelist, githubUsername);
    if (action === 'add' && !listed) setWhitelistOffer({ action, username: githubUsername });
    if (action === 'remove' && listed) {
      if (whitelist.every(entry => entry === githubUsername)) {
        setWhitelistNotice(`@${githubUsername} still has trigger access. Removing the final trigger whitelist entry would allow every GitHub user to trigger ProPR. Review the whitelist in Settings.`);
      } else {
        setWhitelistOffer({ action, username: githubUsername });
      }
    }
  };

  const applyWhitelistOffer = async () => {
    if (!whitelistOffer) return;
    const { action, username: offerUsername } = whitelistOffer;
    setSaving(true);
    setError('');
    try {
      const updated = action === 'add'
        ? await addToTriggerWhitelist(offerUsername)
        : await removeFromTriggerWhitelist(offerUsername);
      setTriggerWhitelist(updated);
      setWhitelistOffer(null);
    } catch (whitelistError) {
      setError(whitelistError instanceof Error ? whitelistError.message : 'Trigger whitelist update failed');
    } finally {
      setSaving(false);
    }
  };

  const addMember = async (event: React.FormEvent) => {
    event.preventDefault();
    const normalizedUsername = username.trim();
    if (saving || whitelistOffer || !normalizedUsername) return;
    setWhitelistOffer(null);
    let added: InstanceMember | undefined;
    await runMutation(async () => {
      added = await addInstanceMember(normalizedUsername, role);
      setUsername('');
    }, () => offerWhitelistChange('add', added?.githubUsername ?? normalizedUsername));
  };

  const updateRole = (member: InstanceMember, nextRole: InstanceRole) => {
    if (member.role === nextRole) return;
    void runMutation(() => updateInstanceMemberRole(member.githubUserId, nextRole));
  };

  const removeMember = async (member: InstanceMember) => {
    if (!window.confirm(`Remove the instance role assigned to @${member.githubUsername}?`)) return;
    setWhitelistOffer(null);
    await runMutation(
      () => removeInstanceMember(member.githubUserId),
      () => offerWhitelistChange('remove', member.githubUsername)
    );
  };

  const roleControlsDisabled = isDemoMode || saving || whitelistOffer !== null;
  const canStoreBootstrapRole = currentUser?.authorizationSource === 'bootstrap'
    && !data.members.some(member => member.githubUserId === currentUser.id && member.role === 'admin');
  const memberState = getCollectionState(loading, data.members.length, error);
  const auditState = getCollectionState(auditLoading, auditEntries.length, auditError);

  return (
    <div className="mx-auto w-full min-w-0 max-w-5xl space-y-4 px-4 py-4 [overflow-wrap:anywhere] sm:space-y-5 sm:px-6 sm:py-6">
      <header>
        <PageHeading>Access</PageHeading>
        <p className="mt-1 text-sm text-muted">
          Administrators manage installation settings. Members can use ProPR but cannot change the installation.
        </p>
      </header>

      <DemoReadOnlyNotice />

      {data.bootstrapAdmins.length > 0 && (
        <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 sm:px-6">
          Environment administrators: {data.bootstrapAdmins.map(name => `@${name}`).join(', ')}.
          These assignments remain authoritative while <code>PROPR_ADMIN_USERS</code> is configured.
        </div>
      )}

      {canStoreBootstrapRole && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 sm:px-6">
          <h2 className="font-medium text-amber-900">Store your administrator role</h2>
          <p className="mt-1 text-sm text-amber-800">
            Your access currently comes from <code>PROPR_ADMIN_USERS</code>. Store it against your numeric
            GitHub ID before removing your username from that environment setting.
          </p>
          <button
            type="button"
            disabled={roleControlsDisabled}
            onClick={() => void runMutation(claimBootstrapAdmin)}
            className="mt-3 rounded-md bg-amber-900 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            Store my administrator role
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 sm:px-6">
          {error}
        </div>
      )}

      {whitelistNotice && (
        <div role="status" className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 sm:px-6">
          {whitelistNotice}
        </div>
      )}

      {whitelistOffer && (
        <div role="status" className="flex flex-col gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 sm:flex-row sm:items-center sm:px-6">
          <p className="min-w-0 flex-1 text-sm text-blue-900">
            {whitelistOffer.action === 'add'
              ? <>@{whitelistOffer.username} is not on the trigger whitelist, so they cannot start ProPR tasks from GitHub. Add them to it too?</>
              : <>@{whitelistOffer.username} is still on the trigger whitelist and can start ProPR tasks from GitHub. Remove them from it too?</>}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => void applyWhitelistOffer()}
              className="rounded-md bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-50"
            >
              {whitelistOffer.action === 'add' ? 'Add to trigger whitelist' : 'Remove from trigger whitelist'}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => setWhitelistOffer(null)}
              className="rounded-md border border-blue-200 bg-white px-3 py-2 text-sm font-medium text-blue-900 hover:bg-blue-100 disabled:opacity-50"
            >
              Not now
            </button>
          </div>
        </div>
      )}

      <form onSubmit={addMember} className="ledger-panel p-4 sm:p-5">
        <h2 className="font-semibold text-ink">Assign an instance role</h2>
        <div className="mt-4 grid max-w-3xl gap-3 sm:grid-cols-[minmax(0,1fr)_11rem_auto] sm:items-end">
          <label className="min-w-0 text-sm font-medium text-slate-700">
            GitHub username
            <input
              value={username}
              onChange={event => setUsername(event.target.value)}
              placeholder="GitHub username"
              disabled={isDemoMode}
              autoComplete="off"
              className="ledger-control mt-1 block h-10 w-full px-3 font-normal touch:h-11"
            />
          </label>
          <label className="min-w-0 text-sm font-medium text-slate-700">
            Instance role
            <select
              value={role}
              onChange={event => setRole(event.target.value as InstanceRole)}
              disabled={isDemoMode}
              className="ledger-control mt-1 block h-10 w-full px-3 font-normal touch:h-11"
            >
              <option value="member">Member</option>
              <option value="admin">Administrator</option>
            </select>
          </label>
          <button
            type="submit"
            disabled={roleControlsDisabled || !username.trim()}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:cursor-not-allowed disabled:opacity-50 touch:h-11"
          >
            <UserPlus className="h-4 w-4" />
            Add user
          </button>
        </div>
        <p className="mt-3 max-w-3xl text-[13px] leading-5 text-muted">
          Instance roles and the GitHub trigger whitelist are separate. After adding or removing a user, you can
          update the whitelist to match; manage it in Settings → Workflow &amp; PR rules → GitHub trigger whitelist.
        </p>
      </form>

      <section aria-labelledby="access-assigned-roles" className="ledger-panel">
        <div className="rounded-t-xl border-b border-hairline bg-slate-50 px-4 py-3 sm:px-5">
          <h2 id="access-assigned-roles" className="font-semibold text-ink">Assigned instance roles</h2>
          <p className="mt-1 text-sm text-muted">Roles assigned directly to users, separate from environment administrator access.</p>
        </div>
        {memberState === 'loading' ? (
          <ListSkeleton rows={3} layout="row" label="Loading access assignments…" className="px-4 py-4 sm:px-6" />
        ) : memberState === 'error' ? null
        : memberState === 'empty' ? (
          <div className="p-8 text-center text-sm text-gray-500">No instance roles assigned yet.</div>
        ) : (
          <ul className="divide-y divide-hairline">
            {data.members.map(member => {
              return (
                <li key={member.githubUserId} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:px-5">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold text-ink">
                      @{member.githubUsername}
                      {member.githubUserId === currentUser?.id && (
                        <span className="ml-2 text-xs font-normal text-muted">(you)</span>
                      )}
                    </div>
                    <div className="mt-1 text-xs leading-5 text-muted">
                      GitHub ID {member.githubUserId} · {member.source === 'managed' ? 'Managed assignment' : 'Assigned in this instance'}
                      {triggerWhitelist && triggerWhitelist.length > 0 && isLoginInWhitelist(triggerWhitelist, member.githubUsername)
                        && ' · on trigger whitelist'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      aria-label={`Role for ${member.githubUsername}`}
                      value={member.role}
                      disabled={roleControlsDisabled}
                      onChange={event => updateRole(member, event.target.value as InstanceRole)}
                      className="ledger-control h-10 min-w-0 flex-1 px-3 text-sm sm:w-44 sm:flex-none touch:h-11"
                    >
                      <option value="member">Member</option>
                      <option value="admin">Administrator</option>
                    </select>
                    <button
                      type="button"
                      aria-label={`Remove ${member.githubUsername}`}
                      title="Remove assigned instance role"
                      disabled={roleControlsDisabled}
                      onClick={() => void removeMember(member)}
                      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-red-50 hover:text-red-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-red-600 disabled:opacity-40 touch:h-11 touch:w-11"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-labelledby="access-role-changes" className="ledger-panel">
        <div className="flex items-center gap-2 rounded-t-xl border-b border-hairline bg-slate-50 px-4 py-3 sm:px-5">
          <History className="h-4 w-4 text-gray-500" aria-hidden="true" />
          <h2 id="access-role-changes" className="font-semibold text-ink">Recent role changes</h2>
        </div>
        {auditError && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 sm:px-6">{auditError}</div>}
        {auditState === 'loading' ? (
          <ListSkeleton rows={3} layout="row" label="Loading role changes…" className="px-4 py-4 sm:px-6" />
        ) : auditState === 'error' ? null
        : auditState === 'empty' ? (
          <div className="px-4 py-6 text-sm text-gray-500 sm:px-6">No role changes recorded yet.</div>
        ) : (
          <ul className="divide-y divide-hairline">
            {auditEntries.map(entry => (
              <li key={entry.id} className="flex flex-col gap-1 px-4 py-3 text-sm text-slate-700 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4 sm:px-5">
                <span className="min-w-0">
                  <span className="font-medium text-ink">@{entry.actorGithubUsername}</span>
                  {' '}{auditDescription(entry)}{' '}
                  <span className="font-medium text-ink">@{entry.targetGithubUsername}</span>
                </span>
                <RelativeTime value={entry.createdAt} className="shrink-0 text-xs tabular-nums text-muted" />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
};

export default AccessManagementPage;
