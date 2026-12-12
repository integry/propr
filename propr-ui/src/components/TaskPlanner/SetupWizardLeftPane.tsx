import React, { useRef } from 'react';
import { PlannerAttachment, GenerationTrace, getAttachmentUrl } from '../../api/proprApi';
import { Paperclip, Loader2 } from 'lucide-react';
import { AttachmentChip, RemoteAttachmentChip } from './ComposerControls';
import { GenerationProgress } from './GenerationProgress';
import { NewModeHeader, EditModeHeader, ScopeError } from './SetupWizardHeaders';
import { PromptIssueSources } from './PromptIssueSources';
import { ManualFileSelector } from './ManualFileSelector';
import { DraftPrerequisitesPanel } from './PlanPrerequisitesPanel';
import { RepoSelection } from '../RepositorySelector';
import { StudioPhaseSwitcher } from './StudioStepper';

interface Repo { name: string; enabled: boolean; baseBranch?: string; starred?: boolean; iconPath?: string | null; }

// New plans only resolve the repository's branch; an existing draft can also report a branch it could not use.
const scopeErrorFor = (isNewMode: boolean, branchError: string | null, repoError: string | null) => (isNewMode ? repoError : branchError || repoError);

function normalizePlannerTextFile(file: File): File {
  if ((!file.type || file.type === 'application/octet-stream') && /\.(txt|md|csv|json|log)$/i.test(file.name)) {
    return new File([file], file.name, { type: 'text/plain' });
  }
  return file;
}

// Extracted: Attachments section
const AttachmentsSection: React.FC<{
  isNewMode: boolean;
  importing?: boolean;
  localFiles: File[];
  files: PlannerAttachment[];
  draftId?: string;
  onRemoveLocalFile?: (fileIndex: number) => void;
  onRemoveFile: (attachmentId: string) => void;
  isUploading: boolean;
  isGenerating: boolean;
  onUploadFile: (file: File) => Promise<void>;
  attachButtonPressed?: boolean;
}> = ({ isNewMode, importing, localFiles, files, draftId, onRemoveLocalFile, onRemoveFile, isUploading, isGenerating, onUploadFile, attachButtonPressed }) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handleFileInputChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    for (const file of Array.from(event.target.files ?? [])) {
      await onUploadFile(normalizePlannerTextFile(file));
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };
  const safeLocalFiles = Array.isArray(localFiles) ? localFiles : [];
  const safeFiles = Array.isArray(files) ? files : [];
  const hasLocalFiles = isNewMode && safeLocalFiles.length > 0;
  const hasRemoteFiles = !isNewMode && safeFiles.length > 0;
  const hasAnyFiles = hasLocalFiles || hasRemoteFiles;

  return (
    <div className="flex items-center gap-3 flex-wrap">
      {/* Attach button - always first */}
      <input
        type="file"
        ref={fileInputRef}
        onChange={handleFileInputChange}
        className="hidden"
        accept={importing ? 'text/plain,text/markdown,text/csv,application/json,.md,.csv,.log,.txt,.json' : 'image/*,text/markdown,.md,.log,.txt,.json'}
        aria-label={importing ? 'Attach plan files' : undefined}
        multiple
      />
      <button
        onClick={() => fileInputRef.current?.click()}
        disabled={isUploading || isGenerating}
        className={`flex items-center gap-1.5 px-4 py-2 text-sm text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors ${
          isGenerating ? 'opacity-50 cursor-not-allowed' : ''
        } ${attachButtonPressed ? 'bg-gray-200 shadow-inner' : ''}`}
      >
        {isUploading ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Uploading...</span>
          </>
        ) : (
          <>
            <Paperclip className="w-4 h-4" />
            <span>Attach files</span>
          </>
        )}
      </button>

      {/* Attached files shown inline after the button */}
      {hasAnyFiles && (
        <div className="flex flex-wrap gap-2">
          {hasLocalFiles && safeLocalFiles.map((file, index) => (
            <AttachmentChip
              key={`file-${index}`}
              file={file}
              onRemove={() => { if (!isGenerating) onRemoveLocalFile?.(index); }}
            />
          ))}
          {hasRemoteFiles && safeFiles.map((attachment) => (
            <RemoteAttachmentChip
              key={attachment.id}
              name={attachment.originalName}
              mimeType={attachment.mimeType}
              tokenEstimate={attachment.tokenEstimate}
              previewUrl={draftId && attachment.mimeType?.startsWith('image/') ? getAttachmentUrl(draftId, attachment.id) : undefined}
              onRemove={() => { if (!isGenerating) onRemoveFile(attachment.id); }}
            />
          ))}
        </div>
      )}
    </div>
  );
};

interface SetupWizardLeftPaneProps {
  isNewMode: boolean;
  importing?: boolean;
  modeChangeDisabled?: boolean;
  onModeChange?: (mode: 'generate' | 'import' | undefined) => void;
  repository: string;
  repos?: Repo[];
  selectedRepo?: string;
  selectedBaseBranch?: string;
  configuredBaseBranch?: string;
  onRepoChange?: (repo: string, selection?: RepoSelection) => void;
  reposLoading?: boolean;
  baseBranch: string;
  isRepoLoading: boolean;
  branchError: string | null;
  repoError: string | null;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  autoResize: () => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  files: PlannerAttachment[];
  localFiles?: File[];
  failedUploads?: File[];
  dismissUpload?: (file: File) => void;
  draftId?: string;
  onRemoveFile: (attachmentId: string) => void;
  onRemoveLocalFile?: (fileIndex: number) => void;
  isUploading: boolean;
  onUploadFile: (file: File) => Promise<void>;
  error: string | null;
  generationError: string | null;
  isGenerating: boolean;
  showGenerationProgress?: boolean;
  generationTrace?: GenerationTrace;
  onAbort: () => Promise<void>;
  // Manual file selection props
  manualFiles: string[];
  onAddManualFile: (filePath: string) => void;
  onRemoveManualFile: (filePath: string) => void;
  hideManualFileSelector?: boolean;
  attachButtonPressed?: boolean;
  /** Generation settings and the Generate button, docked to the bottom edge of the prompt box. */
  composerFooter?: React.ReactNode;
  /** The saved draft's prerequisites, shown under the composer. */
  prerequisites?: Omit<React.ComponentProps<typeof DraftPrerequisitesPanel>, 'isReadOnly'> & { isReadOnly?: boolean };
}

function PlanSourceSelector({ importing, onModeChange, modeChangeDisabled, composerDisabled }: Pick<SetupWizardLeftPaneProps, 'importing' | 'onModeChange' | 'modeChangeDisabled'> & { composerDisabled: boolean }) {
  const spacing = 'px-4 py-3 md:px-2 md:pt-0';
  if (!onModeChange) {
    return importing ? <h2 className={`${spacing} text-sm font-medium text-slate-700`}>Import existing plan</h2> : null;
  }

  return (
    <fieldset aria-label="Plan source" disabled={modeChangeDisabled || composerDisabled} className={`${spacing} flex flex-wrap gap-2`}>
      {(['generate', 'import'] as const).map(mode => {
        const selected = (mode === 'import') === Boolean(importing);
        return (
          <label key={mode} className={`inline-flex min-h-9 cursor-pointer items-center rounded-md border px-2.5 text-xs sm:px-3 sm:text-sm focus-within:ring-2 focus-within:ring-teal-600 ${selected ? 'border-teal-600 bg-teal-50 font-medium text-teal-900' : 'border-slate-200 text-slate-600'}`}>
            <input type="radio" name="plan-source" className="sr-only" checked={selected} onChange={() => onModeChange(mode === 'import' ? mode : undefined)} />
            {mode === 'import' ? 'Import existing plan' : 'Describe a request'}
          </label>
        );
      })}
    </fieldset>
  );
}

function PendingUploads({ files, disabled, retry, dismiss }: {
  files?: File[]; disabled: boolean; retry: (file: File) => Promise<void>; dismiss?: (file: File) => void;
}) {
  return files?.map((file, index) => (
    <div key={index} className="flex items-center gap-2 text-sm text-red-700">
      <span>Not uploaded: {file.name}</span>
      <button type="button" className="underline" disabled={disabled} onClick={() => retry(file)}>Retry upload</button>
      <button type="button" className="underline" disabled={disabled} onClick={() => dismiss?.(file)}>Remove</button>
    </div>
  ));
}

function ComposerIssueSources(props: Pick<SetupWizardLeftPaneProps, 'importing' | 'prompt' | 'isNewMode' | 'selectedRepo' | 'repository' | 'localFiles' | 'files' | 'onUploadFile'> & { disabled: boolean }) {
  if (props.importing) return null;
  const names = props.isNewMode ? props.localFiles?.map(file => file.name) : props.files?.map(file => file.originalName);
  return <PromptIssueSources prompt={props.prompt} repository={(props.isNewMode ? props.selectedRepo : props.repository) || ''}
    attachmentNames={names ?? []} disabled={props.disabled} addFile={props.onUploadFile} />;
}

export const SetupWizardLeftPane: React.FC<SetupWizardLeftPaneProps> = ({
  isNewMode,
  importing,
  onModeChange,
  modeChangeDisabled,
  repository,
  repos = [],
  selectedRepo = '',
  selectedBaseBranch = '',
  configuredBaseBranch,
  onRepoChange,
  reposLoading = false,
  baseBranch,
  isRepoLoading,
  branchError,
  repoError,
  prompt,
  onPromptChange,
  textareaRef,
  autoResize,
  onPaste,
  files,
  localFiles = [],
  failedUploads,
  dismissUpload,
  draftId,
  onRemoveFile,
  onRemoveLocalFile,
  isUploading,
  onUploadFile,
  error,
  generationError,
  isGenerating,
  showGenerationProgress = isGenerating,
  generationTrace,
  onAbort,
  manualFiles,
  onAddManualFile,
  onRemoveManualFile,
  hideManualFileSelector,
  attachButtonPressed,
  composerFooter,
  prerequisites,
}) => {
  const composerDisabled = isGenerating || isUploading;
  const displayError = error || generationError;
  return (
    <div data-testid="setup-wizard-left-pane" className={`w-full ${importing ? 'md:max-w-4xl md:mx-auto' : 'md:w-[65%]'} md:min-w-0 h-auto md:h-full flex flex-col`}>
      {/* Header with repo/branch - Toolbar border for alignment with right pane */}
      <div className="px-4 py-2 md:px-6 md:py-3 border-b border-gray-300">
        {/* With enlarged text the phase pill wraps under repo and branch instead of running beneath the context pane. */}
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {/* Repo and branch share the row with the phase pill, so their percentage widths are of this box. Sized by
              their content, they push the pill to its own line before either has to be cut short. */}
          <div className="flex min-w-0 flex-auto items-center gap-1.5 sm:gap-2">
            {isNewMode ? (
              <NewModeHeader
                reposLoading={reposLoading}
                selectedRepo={selectedRepo}
                selectedBaseBranch={selectedBaseBranch}
                repos={repos}
                onRepoChange={onRepoChange}
                baseBranch={baseBranch}
                isLoadingBranches={isRepoLoading}
                branchError={repoError}
              />
            ) : (
              <EditModeHeader
                repository={repository}
                isRepoLoading={isRepoLoading}
                baseBranch={baseBranch}
                selectedBaseBranch={selectedBaseBranch}
                configuredBaseBranch={configuredBaseBranch}
                branchError={branchError}
                repoError={repoError}
                repos={repos}
                onRepoChange={onRepoChange || (() => {})}
                reposLoading={reposLoading}
              />
            )}
          </div>
          <StudioPhaseSwitcher wrap />
        </div>
        <ScopeError message={scopeErrorFor(isNewMode, branchError, repoError)} />
      </div>

      {/* One composer: prompt, attachments and generation settings. Desktop draws it as one bordered box;
          a phone runs it edge to edge as part of the white page, divided by hairlines. */}
      <div className="md:flex-1 md:min-h-0 md:overflow-auto md:p-4">
        {/* The source choices scroll with the composer so they cannot crowd out its controls at enlarged text sizes. */}
        <PlanSourceSelector importing={importing} onModeChange={onModeChange} modeChangeDisabled={modeChangeDisabled} composerDisabled={composerDisabled} />
        <div data-testid="setup-composer" className="flex flex-col border-b border-slate-100 bg-white md:rounded-lg md:border md:border-slate-200 md:focus-within:border-slate-300 md:focus-within:ring-1 md:focus-within:ring-slate-200">
          <textarea
            ref={textareaRef}
            value={prompt}
            onChange={(e) => onPromptChange(e.target.value)}
            onInput={autoResize}
            onPaste={onPaste}
            disabled={composerDisabled}
            aria-label={importing ? 'Plan source text' : undefined}
            placeholder={importing ? 'Paste your existing plan here or attach a text file below…' : 'Describe the feature, bug fix, or improvement you want to implement...'}
            className={`w-full md:rounded-t-lg text-base text-gray-900 placeholder-gray-400 resize-none leading-relaxed p-4 focus:outline-none max-h-[60vh] ${importing ? 'min-h-[176px] md:min-h-[160px]' : 'min-h-[320px] md:min-h-[160px]'} ${
              composerDisabled ? 'opacity-70 cursor-not-allowed bg-gray-50' : ''
            }`}
          />
          <ComposerIssueSources {...{ importing, prompt, isNewMode, selectedRepo, repository, localFiles, files, onUploadFile }} disabled={composerDisabled} />
          <div className="px-4 py-3 border-t border-slate-100">
            <div className="flex flex-col gap-3">
              <AttachmentsSection
                isNewMode={isNewMode}
                importing={importing}
                localFiles={localFiles}
                files={files}
                draftId={draftId}
                onRemoveLocalFile={onRemoveLocalFile}
                onRemoveFile={onRemoveFile}
                isUploading={isUploading}
                isGenerating={isGenerating}
                onUploadFile={onUploadFile}
                attachButtonPressed={attachButtonPressed}
              />
              <PendingUploads files={failedUploads} disabled={composerDisabled} retry={onUploadFile} dismiss={dismissUpload} />
              {!hideManualFileSelector && (
                <ManualFileSelector
                  manualFiles={manualFiles}
                  onAddFile={onAddManualFile}
                  onRemoveFile={onRemoveManualFile}
                  disabled={composerDisabled}
                />
              )}
            </div>
          </div>
          {composerFooter && (
            <div data-testid="composer-footer" className="rounded-b-lg border-t border-slate-200 bg-slate-50 px-3 py-2">
              {composerFooter}
            </div>
          )}
        </div>
        <DraftPrerequisitesPanel isReadOnly={false} {...prerequisites} />
      </div>

      {/* Error display - above footer */}
      {displayError && (
        <div className="px-6 py-3 bg-red-50 border-b border-red-200 text-red-700 text-sm">
          {displayError}
        </div>
      )}
      {showGenerationProgress && (
        <div className="px-6 py-3 border-b border-gray-100">
          <GenerationProgress trace={generationTrace} onAbort={onAbort} />
        </div>
      )}
    </div>
  );
};
