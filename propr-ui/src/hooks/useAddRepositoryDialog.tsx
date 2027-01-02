import { useState } from 'react';
import { AddRepositoryModal } from '../components/AddRepositoryModal';
import { defaultVisualPreview, type VisualPreviewSettings } from './repositoryVisualPreview';
import type { UseRepositoryManagementResult } from './useRepositoryManagement';

type Options = Pick<UseRepositoryManagementResult, 'availableRepos' | 'suggestionScope' | 'handleAddRepo'> & {
  isReadOnly: boolean;
  requireVisibleRepository?: boolean;
};

export function useAddRepositoryDialog({ availableRepos, suggestionScope, handleAddRepo, isReadOnly, requireVisibleRepository }: Options) {
  const [newRepo, setNewRepo] = useState<string>('');
  const [newAlias, setNewAlias] = useState<string>('');
  const [newBaseBranch, setNewBaseBranch] = useState<string>('');
  const [autoFollowupOnFailedCi, setAutoFollowupOnFailedCi] = useState<boolean>(false);
  const [newVisualPreview, setNewVisualPreview] = useState<VisualPreviewSettings>(defaultVisualPreview);
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);

  const reset = () => {
    setNewRepo('');
    setNewAlias('');
    setNewBaseBranch('');
    setAutoFollowupOnFailedCi(false);
    setNewVisualPreview(defaultVisualPreview());
  };
  const handleOpenModal = () => {
    if (isReadOnly) return;
    reset();
    setIsModalOpen(true);
  };
  const handleCloseModal = () => {
    setIsModalOpen(false);
    reset();
  };
  const handleAddRepoSubmit = () => {
    if (!isReadOnly && handleAddRepo(newRepo, newAlias, newBaseBranch, autoFollowupOnFailedCi, newVisualPreview)) handleCloseModal();
  };
  const dialog = (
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
        requireVisibleRepository={requireVisibleRepository}
      />
  );
  return { dialog, handleOpenModal };
}
