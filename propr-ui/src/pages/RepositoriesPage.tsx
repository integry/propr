import React, { useState, useEffect } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { GripVertical, ArrowLeft } from 'lucide-react';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useRepositoryManagement } from '../hooks/useRepositoryManagement';
import { buildRepositoriesForDisplay, defaultVisualPreview, type VisualPreviewSettings } from '../hooks/repositoryVisualPreview';
import { AddRepositoryModal } from '../components/AddRepositoryModal';
import { RepoActionContainer } from '../components/Repositories';
import { RepositorySaveStatusFooter } from '../components/RepositorySaveStatusFooter';
import { RepositoriesPageHeader } from '../components/RepositoriesPageHeader';
import { getRepoStatusKey } from '../api/repoIndexingApi';
import { findSelectedRepository } from '../components/globalSearchModel';
import { RepositorySettingsBar } from '../components/RepositorySettingsBar';
import { RepositoryListContent } from '../components/RepositoryListContent';
import { useDemoMode } from '../contexts/DemoModeContext';
import { useCurrentUser, userHasPermission } from '../contexts/AuthContext';
import { REPOSITORIES_PATH, repositoryPath, repositorySelectionFromUrl } from '../utils/repositoryPath';

const RepositoriesPage: React.FC = () => {
  useDocumentTitle('Repositories');
  const location = useLocation();
  const navigate = useNavigate();
  const { '*': repositorySplat } = useParams();
  const { isDemoMode } = useDemoMode();
  const currentUser = useCurrentUser();
  const readOnlyReason = isDemoMode ? 'Demo mode is read-only'
    : !currentUser ? 'Sign in to manage repositories'
    : !userHasPermission(currentUser, 'instance.manage_settings') ? 'Administrator access required' : undefined;
  const isReadOnly = readOnlyReason !== undefined;

  const {
    repos, loading, error, availableRepos, suggestionScope, indexingStatuses, saveStatus, showHiddenRepos,
    filteredRepos, hiddenCount, handleStopIndexing, handleReindexRepo, handleAddRepo,
    handleRemoveRepo, handleToggleRepo, handleToggleStar, handleToggleHidden,
    handleUpdateNeedsInputLabel, handleToggleAutoPlanOnIntake, handleToggleAutoCiFollowup, handleToggleCancelCiDuringFollowup, handleUpdateCancelCiWorkflows, handleUpdateNonBlockingChecks,
    handleToggleNotifications, handleUpdateBranchOverride, handleToggleAutoAssign, handleUpdateAutoAssignTarget, handleToggleAutoAssignReview, handleTogglePrTitleStatus, handleUpdateVisualPreview,
    handleToggleShowHidden, handleRetry
  } = useRepositoryManagement();
  const autoAssignHandlers = { onToggle: handleToggleAutoAssign, onUpdateTarget: handleUpdateAutoAssignTarget, onToggleReview: handleToggleAutoAssignReview };

  const [newRepo, setNewRepo] = useState<string>('');
  const [newAlias, setNewAlias] = useState<string>('');
  const [newBaseBranch, setNewBaseBranch] = useState<string>('');
  const [autoFollowupOnFailedCi, setAutoFollowupOnFailedCi] = useState<boolean>(false);
  const [newVisualPreview, setNewVisualPreview] = useState<VisualPreviewSettings>(defaultVisualPreview);
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [navActiveTab, setNavActiveTab] = useState<'chat' | 'improve' | 'browse' | 'todos' | undefined>(undefined);

  // The selected repository is the URL (`/repositories/<owner>/<repo>`), so it
  // survives a reload, can be shared, and Back returns to the list or to the
  // repository that was open before.
  const urlSelection = repositorySelectionFromUrl(repositorySplat, location.search);
  // Match the list's shared settings, including when the selected entry is hidden.
  const displayRepos = buildRepositoriesForDisplay(repos);
  const selectedRepo = urlSelection ? findSelectedRepository(displayRepos, urlSelection) : undefined;
  const selectedRepoId = selectedRepo?.id ?? null;

  // The QuickAddTodo "View Todos" link and older callers name the repository in
  // navigation state; it becomes the repository's URL in place of that entry.
  useEffect(() => {
    const state = location.state as { selectRepo?: string; selectBranch?: string | null; activeTab?: string } | null;
    if (!state?.selectRepo || repos.length === 0) return;
    const match = findSelectedRepository(repos, { selectRepo: state.selectRepo, selectBranch: state.selectBranch });
    if (match && state.activeTab === 'todos') setNavActiveTab('todos');
    navigate(match ? repositoryPath(match, repos) : `${location.pathname}${location.search}`, { replace: true });
  }, [location.pathname, location.search, location.state, navigate, repos]);

  const handleOpenModal = () => {
    if (isReadOnly) return;
    setNewRepo('');
    setNewAlias('');
    setNewBaseBranch('');
    setAutoFollowupOnFailedCi(false);
    setNewVisualPreview(defaultVisualPreview());
    setIsModalOpen(true);
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setNewRepo('');
    setNewAlias('');
    setNewBaseBranch('');
    setAutoFollowupOnFailedCi(false);
    setNewVisualPreview(defaultVisualPreview());
  };

  const handleAddRepoSubmit = () => {
    if (isReadOnly) return;
    if (handleAddRepo(newRepo, newAlias, newBaseBranch, autoFollowupOnFailedCi, newVisualPreview)) {
      setNewRepo('');
      setNewAlias('');
      setNewBaseBranch('');
      setAutoFollowupOnFailedCi(false);
      setNewVisualPreview(defaultVisualPreview());
      setIsModalOpen(false);
    }
  };

  // Selecting pushes a history entry, so Back returns to the list (or the repository before).
  const handleSelectRepo = (repoId: string) => {
    const repo = repos.find(candidate => candidate.id === repoId);
    navigate(!repo || repoId === selectedRepoId ? REPOSITORIES_PATH : repositoryPath(repo, repos));
  };
  const settingsContent = selectedRepo ? (
    <RepositorySettingsBar
      key={selectedRepo.id}
      repo={selectedRepo}
      indexingStatus={indexingStatuses[getRepoStatusKey(selectedRepo.name, selectedRepo.baseBranch)]}
      onToggle={handleToggleRepo}
      onRemove={handleRemoveRepo}
      onStopIndexing={handleStopIndexing}
      onReindex={handleReindexRepo}
      onToggleStar={handleToggleStar}
      onToggleHidden={handleToggleHidden}
      onUpdateNeedsInputLabel={handleUpdateNeedsInputLabel}
      onToggleAutoPlanOnIntake={handleToggleAutoPlanOnIntake}
      onToggleAutoCiFollowup={handleToggleAutoCiFollowup}
      onToggleCancelCiDuringFollowup={handleToggleCancelCiDuringFollowup}
      onUpdateCancelCiWorkflows={handleUpdateCancelCiWorkflows}
      onUpdateNonBlockingChecks={handleUpdateNonBlockingChecks}
      onToggleNotifications={handleToggleNotifications}
      onUpdateBranchOverride={handleUpdateBranchOverride}
      autoAssignHandlers={autoAssignHandlers}
      onTogglePrTitleStatus={handleTogglePrTitleStatus}
      onUpdateVisualPreview={handleUpdateVisualPreview}
      isReadOnly={isReadOnly}
    />
  ) : null;

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden bg-slate-50">
      <RepositoriesPageHeader
        selectedRepoName={selectedRepo?.alias || selectedRepo?.name}
        onAddRepository={handleOpenModal}
        showHiddenRepos={showHiddenRepos}
        onToggleShowHidden={handleToggleShowHidden}
        hiddenCount={hiddenCount}
        readOnlyReason={readOnlyReason}
      />

      {/* One layout for every width, so the action panel is a single live instance:
          resizing across the breakpoint only changes CSS and never remounts it or
          moves its DOM, which would lose its tab, drafts and the focused editor.
          Below lg the list and the selected repository take turns filling the page. */}
      <div className="flex-1 overflow-hidden">
        <PanelGroup direction="horizontal">
          <Panel defaultSize={40} minSize={25} className={selectedRepo ? 'max-lg:hidden' : undefined}>
            <div className="h-full bg-white flex flex-col">
              <div className="flex-1 min-h-0 overflow-y-auto scrollbar-stealth">
                <RepositoryListContent
                  repos={filteredRepos}
                  loading={loading}
                  error={error}
                  indexingStatuses={indexingStatuses}
                  selectedRepoId={selectedRepoId}
                  onSelect={handleSelectRepo}
                  onRetry={handleRetry}
                />
              </div>
              <RepositorySaveStatusFooter saveStatus={saveStatus} error={error} />
            </div>
          </Panel>

          <PanelResizeHandle className="w-2 bg-slate-100 hover:bg-teal-500 transition-colors flex items-center justify-center cursor-col-resize max-lg:hidden">
            <GripVertical size={12} className="text-gray-400" />
          </PanelResizeHandle>

          <Panel defaultSize={60} minSize={30} className={selectedRepo ? undefined : 'max-lg:hidden'}>
            <div className="flex h-full min-w-0 flex-col bg-slate-50">
              {selectedRepo && (
                <div className="flex items-center gap-2 px-4 py-1 border-b border-slate-200 bg-white lg:hidden">
                  <button
                    onClick={() => navigate(REPOSITORIES_PATH)}
                    className="-ml-2.5 rounded-md p-2.5 text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-teal-600"
                    title="Back to repositories"
                  >
                    <ArrowLeft className="w-5 h-5" />
                  </button>
                  <span className="font-medium text-slate-900 truncate">
                    {selectedRepo.alias || selectedRepo.name}
                  </span>
                </div>
              )}
              <div className="flex-1 min-h-0">
                <RepoActionContainer selectedRepo={selectedRepo || null} initialTab={navActiveTab} settingsContent={settingsContent} />
              </div>
              {selectedRepo && (
                <div className="flex-shrink-0 lg:hidden">
                  <RepositorySaveStatusFooter saveStatus={saveStatus} error={error} />
                </div>
              )}
            </div>
          </Panel>
        </PanelGroup>
      </div>

      <AddRepositoryModal
        isOpen={isModalOpen}
        newRepo={newRepo}
        newAlias={newAlias}
        newBaseBranch={newBaseBranch}
        autoFollowupOnFailedCi={autoFollowupOnFailedCi}
        visualPreview={newVisualPreview}
        availableRepos={availableRepos}
        suggestionScope={suggestionScope}
        onRepoChange={setNewRepo}
        onAliasChange={setNewAlias}
        onBaseBranchChange={setNewBaseBranch}
        onAutoFollowupOnFailedCiChange={setAutoFollowupOnFailedCi}
        onVisualPreviewChange={setNewVisualPreview}
        onAdd={handleAddRepoSubmit}
        onClose={handleCloseModal}
        isReadOnly={isReadOnly}
      />
    </div>
  );
};

export default RepositoriesPage;
