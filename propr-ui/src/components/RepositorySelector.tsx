import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { Search, Star, ChevronDown, X, Github, Loader2 } from 'lucide-react';
import { fetchEnabledRepos } from '../utils/repoHelpers';
import { RepositoryIcon } from './RepositoryIcon';
import { formatCount } from '../utils/dateFormat';
import { RepositoryGroups, RepositoryRow, isPinnedRepository, repositoryListStyles, repositoryKey as repoKey, sortRepositories as sortRepos } from '@propr/shared/dist/repositoryPresentation.js';

export interface RepoOption {
  name: string;
  enabled: boolean;
  baseBranch?: string;
  starred?: boolean;
  iconPath?: string | null;
  /** Commit or branch from which iconPath was discovered. */
  iconRevision?: string | null;
  /** Custom label shown instead of the owner/repo name. */
  displayName?: string;
  /** Count badge rendered next to the label. */
  count?: number;
  /** Extra text to match when filtering (searched alongside name and displayName). */
  searchText?: string;
}

export interface RepoSelection {
  repo: string;
  baseBranch?: string;
  option: RepoOption;
}

interface RepositorySelectorProps {
  repos?: RepoOption[];
  selectedRepo: string;
  /** Optional base branch to disambiguate duplicate repo names on mount/rerender.
   *  Note: current call sites only persist `selectedRepo` — branch selection is only
   *  maintained within the component instance via `selectedRepoKeyOverride`. To survive
   *  remounts or route-state rehydration, parents must also wire this prop. */
  selectedBaseBranch?: string;
  onRepoChange: (repo: string, selection?: RepoSelection) => void;
  onReposLoaded?: (repos: RepoOption[]) => void;
  disabled?: boolean;
  isLoading?: boolean;
  placeholder?: string;
  variant?: 'default' | 'breadcrumb';
  /** `compact` fits the default trigger into a 36px toolbar: a 28px button with small inline text. */
  size?: 'default' | 'compact';
  /** `title` draws the default trigger as a page title: borderless, centered, semibold. */
  appearance?: 'field' | 'title';
  className?: string;
  labelLayout?: 'inline' | 'stacked';
  /** Layout of the open list's rows; defaults to `labelLayout`. A stacked list opens at least 20rem wide so long names fit, narrowing to fit the viewport on smaller screens. */
  menuLabelLayout?: 'inline' | 'stacked';
  /** Drops the selected repository's count from the trigger below `sm`; the open list still shows every count. */
  hideCountOnMobile?: boolean;
  /** Breadcrumb only: appended to the repository label, e.g. a `/main` branch suffix on phones. */
  labelSuffix?: React.ReactNode;
}

const FormatRepoName: React.FC<{ name: string }> = ({ name }) => {
  const parts = name.split('/');
  if (parts.length === 2) return <><span className="text-muted">{parts[0]}/</span><span className="font-medium">{parts[1]}</span></>;
  return <span>{name}</span>;
};

const StackedRepoLabel: React.FC<{ repo: RepoOption }> = ({ repo }) => {
  const parts = repo.name.split('/');

  if (repo.displayName || parts.length !== 2) {
    return <span className="block truncate text-sm">{repo.displayName || repo.name}</span>;
  }

  return (
    <span className="min-w-0 flex flex-col leading-none">
      <span className="truncate text-[10px] text-muted">{parts[0]}</span>
      <span className="truncate text-xs font-medium text-ink">
        {parts[1]}
        {repo.baseBranch && <span className="font-normal text-muted"> ({repo.baseBranch})</span>}
      </span>
    </span>
  );
};

const RepoLabel: React.FC<{ repo: RepoOption; labelLayout: 'inline' | 'stacked' }> = ({ repo, labelLayout }) => (
  labelLayout === 'stacked'
    ? <StackedRepoLabel repo={repo} />
    : (repo.displayName ? <>{repo.displayName}</> : <><FormatRepoName name={repo.name} />{repo.baseBranch && <span className="text-muted"> ({repo.baseBranch})</span>}</>)
);

const RepoCountBadge: React.FC<{ count: number; className?: string }> = ({ count, className = '' }) => <span data-repo-count className={`inline-flex items-center justify-center px-1.5 py-0.5 text-xs font-medium rounded-full bg-gray-100 text-gray-600 flex-shrink-0 ${className}`}>{formatCount(count)}</span>;

const RepoItem: React.FC<{
  repo: RepoOption;
  isSelected: boolean;
  onSelect: (repo: RepoOption) => void;
  labelLayout: 'inline' | 'stacked';
}> = ({ repo, isSelected, onSelect, labelLayout }) => (
  <RepositoryRow
    repo={repo}
    selected={isSelected}
    onSelect={() => onSelect(repo)}
    icon={<RepositoryIcon repository={repo.name} iconPath={repo.iconPath} revision={repo.iconRevision || repo.baseBranch} className="propr-repo-icon" />}
    label={labelLayout === 'stacked' ? <StackedRepoLabel repo={repo} /> : undefined}
    trailing={repo.count !== undefined ? <RepoCountBadge count={repo.count} /> : undefined}
  />
);

const FilterInput: React.FC<{
  inputRef: React.RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (value: string) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
}> = ({ inputRef, value, onChange, onKeyDown }) => (
  <div className="border-b border-hairline p-2">
    <div className="relative">
      <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        aria-label="Filter repositories"
        placeholder="Filter repositories..."
        className="ledger-control w-full py-1.5 pl-8 pr-8 text-base placeholder:text-muted max-sm:h-10 max-sm:pr-10 sm:text-sm"
      />
      {value && (
        <button
          type="button"
          aria-label="Clear repository filter"
          onClick={() => { onChange(''); inputRef.current?.focus(); }}
          className="absolute right-0 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-md text-muted hover:bg-slate-100 hover:text-ink focus-visible:-outline-offset-2 sm:right-1 sm:h-7 sm:w-7"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </div>
  </div>
);

const getBreadcrumbLabel = (
  selectedRepoData: RepoOption | undefined,
  selectedRepo: string,
  placeholder: string,
  reposCount: number
) => {
  if (selectedRepoData?.displayName) return selectedRepoData.displayName;
  // The breadcrumb sits next to a branch chip (or carries a branch suffix on phones), so the label is the repository alone; the title keeps the branch.
  if (selectedRepo) return selectedRepo.split('/')[1] || selectedRepo;
  return reposCount === 0 ? 'No repositories' : placeholder;
};

const getBreadcrumbTitle = (
  selectedRepoData: RepoOption | undefined,
  selectedRepo: string,
  placeholder: string,
  reposCount: number
) => {
  if (selectedRepoData?.displayName) return selectedRepoData.displayName;
  if (selectedRepoData?.baseBranch) return `${selectedRepoData.name} (${selectedRepoData.baseBranch})`;
  if (selectedRepo) return selectedRepo;
  return reposCount === 0 ? 'No repositories' : placeholder;
};

const BreadcrumbTrigger: React.FC<{
  selectedRepoData: RepoOption | undefined;
  selectedRepo: string;
  placeholder: string;
  reposCount: number;
  disabled: boolean;
  isOpen: boolean;
  onClick: () => void;
  labelSuffix?: React.ReactNode;
}> = ({ selectedRepoData, selectedRepo, placeholder, reposCount, disabled, isOpen, onClick, labelSuffix }) => (
  <>
    {/* From md the breadcrumb shares its row with the branch chip and truncates; a phone's pill has a row of its own
        (the phase badge wraps under it), so with enlarged text its repository/branch label wraps rather than being cut. */}
    <button type="button" onClick={onClick} aria-expanded={isOpen} disabled={disabled || reposCount === 0} className="appearance-none bg-transparent border-none text-sm py-0.5 font-mono text-left text-slate-700 hover:text-teal-700 cursor-pointer transition-colors max-w-full min-w-0 flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-50" title={getBreadcrumbTitle(selectedRepoData, selectedRepo, placeholder, reposCount)}>
      {selectedRepoData ? <RepositoryIcon repository={selectedRepoData.name} iconPath={selectedRepoData.iconPath} revision={selectedRepoData.iconRevision || selectedRepoData.baseBranch} /> : <Github className="w-4 h-4 text-muted flex-shrink-0" />}
      <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere] md:truncate">{getBreadcrumbLabel(selectedRepoData, selectedRepo, placeholder, reposCount)}{labelSuffix}</span>
      {/* Keep the chevron in flow so intrinsic trigger sizing includes its width. Only the label shrinks. */}
      <ChevronDown className={`w-3.5 h-3.5 text-muted flex-shrink-0 pointer-events-none transition-transform ${isOpen ? 'rotate-180' : ''}`} />
    </button>
  </>
);

const defaultTriggerStyles = (size: 'default' | 'compact', appearance: 'field' | 'title', labelLayout: 'inline' | 'stacked') => {
  const compact = size === 'compact';
  const title = appearance === 'title';
  return {
    iconClassName: compact ? 'w-3.5 h-3.5' : 'w-4 h-4',
    padding: compact ? 'h-7 touch:h-8 px-2 gap-1.5 text-xs' : `px-3 ${labelLayout === 'stacked' ? 'py-1 min-h-[38px]' : 'py-2'} gap-2`,
    textSize: compact ? 'text-xs' : title ? 'text-sm font-semibold' : 'text-sm',
    // A title hugs its label in the middle of the bar; a field fills it from the left.
    labelFlow: title ? 'min-w-0' : 'flex-1 min-w-0 text-left',
    chrome: title
      ? 'justify-center rounded-md border border-transparent bg-white text-ink hover:bg-slate-50 disabled:bg-slate-50 disabled:text-muted'
      : 'ledger-control',
  };
};

const DefaultTrigger: React.FC<{
  selectedRepoData: RepoOption | undefined;
  selectedRepo: string;
  placeholder: string;
  reposCount: number;
  disabled: boolean;
  isLoading: boolean;
  isOpen: boolean;
  onClick: () => void;
  labelLayout: 'inline' | 'stacked';
  size: 'default' | 'compact';
  appearance: 'field' | 'title';
  hideCountOnMobile: boolean;
}> = ({ selectedRepoData, selectedRepo, placeholder, reposCount, disabled, isLoading, isOpen, onClick, labelLayout, size, appearance, hideCountOnMobile }) => {
  const { iconClassName, padding, textSize, labelFlow, chrome } = defaultTriggerStyles(size, appearance, labelLayout);
  return (
    <button type="button" onClick={onClick} aria-expanded={isOpen} disabled={disabled || isLoading || reposCount === 0} title={getBreadcrumbTitle(selectedRepoData, selectedRepo, placeholder, reposCount)} className={`w-full min-w-0 ${padding} ${chrome} flex items-center disabled:cursor-not-allowed`}>
      {selectedRepoData ? (
        <>
          <RepositoryIcon repository={selectedRepoData.name} iconPath={selectedRepoData.iconPath} revision={selectedRepoData.iconRevision || selectedRepoData.baseBranch} className={iconClassName} />
          <span className={`${labelFlow} ${labelLayout === 'stacked' ? '' : `truncate ${textSize}`}`}>
            <RepoLabel repo={selectedRepoData} labelLayout={labelLayout} />
          </span>
          {selectedRepoData.count !== undefined && (
            <RepoCountBadge
              count={selectedRepoData.count}
              className={labelLayout === 'stacked' || hideCountOnMobile ? 'hidden sm:inline-flex' : ''}
            />
          )}
          {selectedRepoData.starred && <Star className="w-3.5 h-3.5 text-amber-500 fill-amber-500 flex-shrink-0" />}
        </>
      ) : (
        <>
          {isLoading ? <Loader2 className={`${iconClassName} text-muted flex-shrink-0 animate-spin`} /> : <Github className={`${iconClassName} text-muted flex-shrink-0`} />}
          <span className={`${labelFlow} truncate text-muted ${textSize}`}>{isLoading ? 'Loading repositories...' : selectedRepo ? <FormatRepoName name={selectedRepo} /> : reposCount === 0 ? 'No repositories configured' : placeholder}</span>
        </>
      )}
      <ChevronDown className={`${iconClassName} text-muted flex-shrink-0 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
    </button>
  );
};

export const RepositorySelector: React.FC<RepositorySelectorProps> = ({
  repos: externalRepos,
  selectedRepo,
  selectedBaseBranch,
  onRepoChange,
  onReposLoaded,
  disabled = false,
  isLoading = false,
  placeholder = 'Select repository',
  variant = 'default',
  size = 'default',
  appearance = 'field',
  className = '',
  labelLayout = 'inline',
  menuLabelLayout = labelLayout,
  hideCountOnMobile = false,
  labelSuffix
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [selectedRepoKeyOverride, setSelectedRepoKeyOverride] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const [internalRepos, setInternalRepos] = useState<RepoOption[]>([]);
  const [internalLoading, setInternalLoading] = useState(false);
  const onReposLoadedRef = useRef(onReposLoaded);
  onReposLoadedRef.current = onReposLoaded;

  useEffect(() => {
    if (externalRepos !== undefined) return;
    setInternalLoading(true);
    fetchEnabledRepos().then(loaded => {
      setInternalRepos(loaded);
      onReposLoadedRef.current?.(loaded);
    }).catch(() => {}).finally(() => setInternalLoading(false));
  }, [externalRepos !== undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  const repos = externalRepos ?? internalRepos;
  const effectiveLoading = isLoading || (externalRepos === undefined && internalLoading);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        setFilter('');
      }
    };
    if (isOpen) document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  useEffect(() => { if (isOpen && inputRef.current) inputRef.current.focus(); }, [isOpen]);

  const { pinnedRepos, starredRepos, otherRepos } = useMemo(() => {
    const lowerFilter = filter.toLowerCase();
    const filtered = repos.filter(repo =>
      repo.name.toLowerCase().includes(lowerFilter) ||
      (repo.displayName && repo.displayName.toLowerCase().includes(lowerFilter)) ||
      (repo.searchText && repo.searchText.toLowerCase().includes(lowerFilter))
    );
    const listed = filtered.filter(r => !isPinnedRepository(r));
    return {
      pinnedRepos: filtered.filter(isPinnedRepository),
      starredRepos: sortRepos(listed.filter(r => r.starred)),
      otherRepos: sortRepos(listed.filter(r => !r.starred)),
    };
  }, [repos, filter]);

  useEffect(() => {
    if (!selectedRepoKeyOverride) return;
    const selectedOverride = repos.find(repo => repoKey(repo) === selectedRepoKeyOverride);
    if (!selectedOverride || selectedOverride.name !== selectedRepo) {
      setSelectedRepoKeyOverride(null);
    } else if (selectedBaseBranch && selectedOverride.baseBranch !== selectedBaseBranch) {
      // Parent changed the branch for the same repo — honour the parent's selection
      setSelectedRepoKeyOverride(null);
    }
  }, [repos, selectedRepo, selectedRepoKeyOverride, selectedBaseBranch]);

  const selectedRepoData = useMemo(() => {
    if (selectedRepoKeyOverride) {
      const selectedOverride = repos.find(repo => repoKey(repo) === selectedRepoKeyOverride && repo.name === selectedRepo);
      if (selectedOverride) return selectedOverride;
    }
    // Use selectedBaseBranch to deterministically resolve duplicate repo names
    if (selectedBaseBranch) {
      const branchMatch = repos.find(repo => repo.name === selectedRepo && repo.baseBranch === selectedBaseBranch);
      if (branchMatch) return branchMatch;
    }
    return repos.find(repo => repo.name === selectedRepo);
  }, [repos, selectedRepo, selectedRepoKeyOverride, selectedBaseBranch]);

  const selectedRepoKeyValue = selectedRepoData ? repoKey(selectedRepoData) : null;

  const handleSelect = useCallback((repo: RepoOption) => {
    setSelectedRepoKeyOverride(repoKey(repo));
    onRepoChange(repo.name, {
      repo: repo.name,
      baseBranch: repo.baseBranch,
      option: repo,
    });
    setIsOpen(false);
    setFilter('');
  }, [onRepoChange]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setIsOpen(false);
      setFilter('');
    } else if (e.key === 'Enter' && pinnedRepos.length + starredRepos.length + otherRepos.length === 1) {
      const singleRepo = pinnedRepos[0] || starredRepos[0] || otherRepos[0];
      handleSelect(singleRepo);
    }
  }, [pinnedRepos, starredRepos, otherRepos, handleSelect]);

  const handleToggle = useCallback(() => {
    if (!disabled && !effectiveLoading) setIsOpen(prev => {
      if (prev) setFilter('');
      return !prev;
    });
  }, [disabled, effectiveLoading]);

  const menuPosition = variant === 'breadcrumb'
    ? 'left-0 w-72'
    : menuLabelLayout === 'stacked'
      // Filters sit at the right of their toolbar, so a menu wider than its trigger grows leftward.
      ? 'right-0 w-full min-w-[min(20rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)]'
      : size === 'compact' ? 'right-0 w-72' : 'left-0 right-0';

  const dropdownContent = isOpen && (
    <div className={`absolute top-full ${menuPosition} z-50 mt-1 overflow-hidden rounded-xl border border-hairline bg-white shadow-lg`}>
      <FilterInput inputRef={inputRef} value={filter} onChange={setFilter} onKeyDown={handleKeyDown} />
      <div className="repository-options max-h-64 overflow-y-auto overscroll-contain">
        <style>{repositoryListStyles}</style>
        <RepositoryGroups pinnedRepos={pinnedRepos} starredRepos={starredRepos} otherRepos={otherRepos} renderRow={repo => (
          <RepoItem repo={repo} isSelected={selectedRepoKeyValue === repoKey(repo)} onSelect={handleSelect} labelLayout={menuLabelLayout} />
        )} />
      </div>
    </div>
  );

  if (variant === 'breadcrumb') {
    return (
      <div ref={containerRef} className={`relative inline-flex min-w-0 max-w-full items-center ${className}`}>
        <BreadcrumbTrigger selectedRepoData={selectedRepoData} selectedRepo={selectedRepo} placeholder={placeholder} reposCount={repos.length} disabled={disabled} isOpen={isOpen} onClick={handleToggle} labelSuffix={labelSuffix} />
        {dropdownContent}
      </div>
    );
  }

  return (
    <div ref={containerRef} className={`relative min-w-0 ${className}`}>
      <DefaultTrigger selectedRepoData={selectedRepoData} selectedRepo={selectedRepo} placeholder={placeholder} reposCount={repos.length} disabled={disabled} isLoading={effectiveLoading} isOpen={isOpen} onClick={handleToggle} labelLayout={labelLayout} size={size} appearance={appearance} hideCountOnMobile={hideCountOnMobile} />
      {dropdownContent}
    </div>
  );
};

export default RepositorySelector;
