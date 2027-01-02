import { Link } from 'react-router-dom';
import { useRepositoryManagement } from '../../hooks/useRepositoryManagement';
import { useAddRepositoryDialog } from '../../hooks/useAddRepositoryDialog';
import { useCurrentUser, userHasPermission } from '../../contexts/AuthContext';
import { useDemoMode } from '../../contexts/DemoModeContext';
import { primary, secondary } from './firstRunModel';

export default function FirstRunRepository({ onSetupContinue }: { onSetupContinue: () => void }) {
  const { repos, loading, error, availableRepos, suggestionScope, saveStatus, handleAddRepo, handleRetry } = useRepositoryManagement();
  const user = useCurrentUser();
  const { isDemoMode } = useDemoMode();
  const isReadOnly = isDemoMode || !userHasPermission(user, 'instance.manage_settings');
  const { dialog, handleOpenModal } = useAddRepositoryDialog({ availableRepos, suggestionScope, handleAddRepo, isReadOnly, requireVisibleRepository: true });
  const verifiedChoices = suggestionScope === 'installation' && availableRepos.length > 0;
  const settled = !loading && saveStatus !== 'saving' && saveStatus !== 'error';
  return <div className="space-y-4">
    <p>Choose the repository ProPR should work in. Review the branch and settings before adding it.</p>
    {!verifiedChoices && <p className="text-slate-600">No installation repositories confirmed yet. Check GitHub App access or use <Link className="underline" to="/repositories">repository settings</Link> for manual configuration.</p>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    <button type="button" disabled={!settled || !verifiedChoices || isReadOnly} onClick={handleOpenModal} className={primary}>Choose a repository</button>
    {saveStatus === 'saving' && <p role="status">Saving repository…</p>}
    {saveStatus === 'error' && <button type="button" className={secondary} onClick={handleRetry}>Reload repository settings</button>}
    {settled && !error && repos.some(r => r.enabled) && <button type="button" className={secondary} onClick={onSetupContinue}>Continue with saved repository</button>}
    {dialog}
  </div>;
}
