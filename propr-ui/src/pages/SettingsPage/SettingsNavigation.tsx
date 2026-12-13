import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  Bot,
  ChevronRight,
  GitPullRequest,
  type LucideIcon,
  Plug,
  Puzzle,
  RefreshCcw,
  Search,
  Server,
  ShieldCheck,
  FlaskConical,
  Info,
  Wrench
} from 'lucide-react';
import { SETTINGS_BLOCK, SETTINGS_CONTAINER } from './settingsStyles';
import SettingsInspector from './SettingsInspector';
import { MobileCategoryHeader, SettingsSearchField } from './SettingsNavigationParts';
import { useDesktopLayout } from '../../hooks/useDesktopLayout';
import { SettingsSectionVisibleContext } from './settingsSectionVisibility';

export type SettingsCategoryId =
  | 'models'
  | 'workflow'
  | 'ultrafix'
  | 'sandbox'
  | 'runners'
  | 'agent-extensions'
  | 'integrations'
  | 'notifications'
  | 'maintenance'
  | 'experimental'
  | 'about';

interface SettingsCategory {
  id: SettingsCategoryId;
  label: string;
  description: string;
  icon: LucideIcon;
  /**
   * Leave the category out of the list when the viewer has no section in it,
   * rather than offer an empty page (Maintenance is administrator-only).
   */
  hideWhenEmpty?: boolean;
}

// eslint-disable-next-line react-refresh/only-export-components
export const SETTINGS_CATEGORIES: SettingsCategory[] = [
  {
    id: 'models',
    label: 'AI models & reasoning',
    description: 'Choose models and configure the repository knowledge base.',
    icon: Bot
  },
  {
    id: 'workflow',
    label: 'Workflow & PR rules',
    description: 'Processing rules, GitHub triggers, and assignment gates.',
    icon: GitPullRequest
  },
  {
    id: 'ultrafix',
    label: 'Ultrafix & escalation',
    description: 'Fix-and-review loops and model escalation.',
    icon: RefreshCcw
  },
  {
    id: 'sandbox',
    label: 'Sandbox & network',
    description: 'Network access and run watchdogs for agent containers.',
    icon: ShieldCheck
  },
  {
    id: 'runners',
    label: 'Runners',
    description: 'Machines agent runs execute on: built-in, remote and provider-backed runners, their limits and rates.',
    icon: Server,
    hideWhenEmpty: true
  },
  {
    id: 'agent-extensions',
    label: 'Agent extensions & packages',
    description: 'MCP tools, skills and system packages available to agents in their containers.',
    icon: Puzzle
  },
  {
    id: 'integrations',
    label: 'Integrations & MCP',
    description: 'Connect supporting services around the agents.',
    icon: Plug
  },
  {
    id: 'notifications',
    label: 'Notifications',
    description: 'Choose which updates reach your inbox and browser.',
    icon: Bell
  },
  {
    id: 'maintenance',
    label: 'Maintenance',
    description: 'Operator upkeep: instance data, held follow-ups, idle shutdown and agent runtime Sprites.',
    icon: Wrench,
    hideWhenEmpty: true
  },
  {
    id: 'experimental',
    label: 'Experimental',
    description: 'Opt-in features and preferences that do not change how agents run.',
    icon: FlaskConical
  },
  {
    id: 'about',
    label: 'About & updates',
    description: 'The ProPR version this instance runs, the latest release and updates.',
    icon: Info,
    hideWhenEmpty: true
  }
];

export const DEFAULT_SETTINGS_CATEGORY: SettingsCategoryId = SETTINGS_CATEGORIES[0].id;

export interface SettingsNavigationSection {
  id: string;
  category: SettingsCategoryId;
  searchText: string;
  content: React.ReactNode;
}

interface SettingsNavigationProps {
  sections: SettingsNavigationSection[];
  isReadOnly?: boolean;
  activeCategory?: SettingsCategoryId;
  onActiveCategoryChange?(category: SettingsCategoryId): void;
  /** Page title block, aligned to the settings container. Phones hide it inside a category. */
  header?: React.ReactNode;
  /**
   * Whether phones open straight into the active category (the route names
   * one) rather than on the category list.
   */
  openCategoryOnMobile?: boolean;
}

// eslint-disable-next-line react-refresh/only-export-components
export function matchesSettingsSearch(section: SettingsNavigationSection, query: string): boolean {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;

  const searchableText = `${section.id} ${section.searchText}`.toLocaleLowerCase();
  return terms.every(term => searchableText.includes(term));
}

const NEXT_TAB_KEYS: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };

interface SettingsRailTabProps {
  category: SettingsCategory;
  selected: boolean;
  /** The rail's single Tab stop: the selected item, or the one arrow keys last moved to. */
  focusable: boolean;
  tabRef(element: HTMLButtonElement | null): void;
  onSelect(): void;
  onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>): void;
}

/** A rail item on wider screens; a full-width row with a chevron on phones. */
const SettingsRailTab: React.FC<SettingsRailTabProps> = ({ category, selected, focusable, tabRef, onSelect, onKeyDown }) => {
  const Icon = category.icon;
  return (
    <button
      ref={tabRef}
      id={`settings-tab-${category.id}`}
      type="button"
      role="tab"
      aria-selected={selected}
      aria-controls={`settings-panel-${category.id}`}
      tabIndex={focusable ? 0 : -1}
      title={category.description}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className={`flex w-full items-center gap-3 px-1 py-3 text-left text-sm font-medium text-slate-800 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 md:gap-2 md:rounded-lg md:px-2.5 md:py-2 md:text-[13px] ${
        selected
          ? 'md:bg-teal-50 md:font-semibold md:text-teal-700'
          : 'md:text-slate-600 md:hover:bg-slate-50 md:hover:text-slate-900'
      }`}
    >
      <Icon aria-hidden="true" className={`h-4 w-4 flex-shrink-0 text-slate-500 ${selected ? 'md:text-teal-600' : 'md:text-slate-400'}`} />
      <span className="min-w-0 flex-1">{category.label}</span>
      <ChevronRight aria-hidden="true" className="ml-auto h-4 w-4 flex-shrink-0 text-slate-300 md:hidden" />
    </button>
  );
};

interface SettingsCategoryPanelProps {
  category: SettingsCategory;
  sections: SettingsNavigationSection[];
  activeCategory: SettingsCategoryId;
  normalizedQuery: string;
  matchedSectionIds: Set<string>;
  isReadOnly: boolean;
}

/** One category's blocks: its tab panel, or its group of search results. */
const SettingsCategoryPanel: React.FC<SettingsCategoryPanelProps> = ({
  category,
  sections,
  activeCategory,
  normalizedQuery,
  matchedSectionIds,
  isReadOnly,
}) => {
  const visibleSections = normalizedQuery
    ? sections.filter(section => matchedSectionIds.has(section.id))
    : sections;
  const categoryIsVisible = normalizedQuery
    ? visibleSections.length > 0
    : activeCategory === category.id;
  const lastVisibleSection = visibleSections[visibleSections.length - 1];

  return (
    <section
      id={`settings-panel-${category.id}`}
      role={normalizedQuery ? 'region' : 'tabpanel'}
      aria-labelledby={`settings-tab-${category.id}`}
      hidden={!categoryIsVisible}
      className={normalizedQuery ? 'mb-12' : undefined}
    >
      {/* Search results mix categories, so only they name the category a match came from. */}
      {normalizedQuery && (
        <h3 className="mb-6 text-sm font-semibold text-slate-900">{category.label}</h3>
      )}

      {/* Each block is closed by its own rule, so trailing helper text never drifts under the next block's header. */}
      <div>
        {sections.map(section => (
          <div
            key={section.id}
            hidden={!visibleSections.includes(section)}
            className={section === lastVisibleSection ? undefined : SETTINGS_BLOCK}
            data-settings-section={section.id}
          >
            {/* Override the fieldset default so tables cannot widen the reading pane. */}
            <fieldset disabled={isReadOnly} className={`min-w-0 ${isReadOnly ? 'opacity-70' : ''}`}>
              <SettingsSectionVisibleContext.Provider value={categoryIsVisible && visibleSections.includes(section)}>
                {section.content}
              </SettingsSectionVisibleContext.Provider>
            </fieldset>
          </div>
        ))}
      </div>
    </section>
  );
};

/** The categories to list: all of them, less any hide-when-empty one without sections. */
const visibleSettingsCategories = (sections: SettingsNavigationSection[]): SettingsCategory[] =>
  SETTINGS_CATEGORIES.filter(category =>
    !category.hideWhenEmpty || sections.some(section => section.category === category.id));

/**
 * The category to open. A link to one this viewer cannot see (?tab=maintenance
 * for a non-administrator) opens the default category instead of an empty page.
 */
const openableCategory = (visible: SettingsCategory[], requested: SettingsCategoryId): SettingsCategory =>
  visible.find(category => category.id === requested)
    ?? visible.find(category => category.id === DEFAULT_SETTINGS_CATEGORY)
    ?? visible[0];

/**
 * Settings as a split-pane console: a vertical category rail on the left, a
 * reading pane held to `max-w-2xl`, and on 2xl screens an inspector that
 * explains the open category. The selected rail item names the open category,
 * so the pane carries no second heading for it.
 *
 * Phones drill in instead: the rail becomes a full-width list of categories,
 * and choosing one replaces the list with that category under a
 * "Settings" back button.
 */
const SettingsNavigation: React.FC<SettingsNavigationProps> = ({
  sections,
  isReadOnly = false,
  activeCategory: controlledActiveCategory,
  onActiveCategoryChange,
  header,
  openCategoryOnMobile = false,
}) => {
  const [localActiveCategory, setLocalActiveCategory] = useState<SettingsCategoryId>(DEFAULT_SETTINGS_CATEGORY);
  const [query, setQuery] = useState('');
  const [mobileCategoryOpen, setMobileCategoryOpen] = useState(openCategoryOnMobile);
  // Phones move focus through the category list without opening anything.
  const [focusedCategory, setFocusedCategory] = useState<SettingsCategoryId | null>(null);
  const isDesktop = useDesktopLayout();
  const tabRefs = useRef<Partial<Record<SettingsCategoryId, HTMLButtonElement | null>>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const visibleCategories = useMemo(() => visibleSettingsCategories(sections), [sections]);
  const activeCategoryDetails = openableCategory(visibleCategories, controlledActiveCategory ?? localActiveCategory);
  const activeCategory = activeCategoryDetails.id;
  const normalizedQuery = query.trim();

  // A route that names a category (a deep link, or a notification opening
  // its settings) opens that category on phones too.
  useEffect(() => {
    if (openCategoryOnMobile) setMobileCategoryOpen(true);
  }, [openCategoryOnMobile, activeCategory]);

  // A newly opened category, or the list a phone returns to, starts at its top.
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [activeCategory, mobileCategoryOpen]);

  // Phones search from the category list, so clearing a search returns there
  // rather than to a category opened before the search began.
  const handleQueryChange = (nextQuery: string): void => {
    if (nextQuery.trim() && !normalizedQuery) setMobileCategoryOpen(false);
    setQuery(nextQuery);
    // Both clear buttons disappear on activation; keep focus in the search field.
    if (!nextQuery) searchRef.current?.focus();
  };

  const selectCategory = (category: SettingsCategoryId): void => {
    setLocalActiveCategory(category);
    setFocusedCategory(null);
    onActiveCategoryChange?.(category);
    setQuery('');
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let nextIndex: number | null = null;
    if (event.key in NEXT_TAB_KEYS) {
      nextIndex = (index + NEXT_TAB_KEYS[event.key] + visibleCategories.length) % visibleCategories.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = visibleCategories.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const next = visibleCategories[nextIndex].id;
    // Wider screens show the rail beside the pane, so arrows select as they
    // move. On phones selecting would replace the list with the category
    // (a routed category opens there), hiding the item just focused, so
    // arrows only move focus and Enter, Space or a tap opens it.
    if (isDesktop) selectCategory(next);
    else setFocusedCategory(next);
    tabRefs.current[next]?.focus();
  };

  const matchedSectionIds = useMemo(
    () => new Set(sections.filter(section => matchesSettingsSearch(section, normalizedQuery)).map(section => section.id)),
    [normalizedQuery, sections]
  );

  const searchResultCount = normalizedQuery ? matchedSectionIds.size : 0;
  // Phones show either the category list (with search) or one category, never both.
  const phoneShowsCategory = mobileCategoryOpen && !normalizedQuery;

  return (
    <>
      <div className={`flex-shrink-0 border-b border-hairline py-3 sm:py-4 ${phoneShowsCategory ? 'hidden md:block' : ''}`} data-settings-header>
        <div className={SETTINGS_CONTAINER}>{header}</div>
      </div>

      {phoneShowsCategory && (
        <MobileCategoryHeader
          label={activeCategoryDetails.label}
          isReadOnly={isReadOnly}
          onBack={() => setMobileCategoryOpen(false)}
        />
      )}

      {/* Outside the rail, which phones hide inside a category, so announcements reach both phone screens. */}
      <p className="sr-only" aria-live="polite" data-settings-announcement>
        {normalizedQuery
          ? `${searchResultCount} settings ${searchResultCount === 1 ? 'section' : 'sections'} found.`
          : `${activeCategoryDetails.label} settings selected.`}
      </p>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto bg-white" data-settings-scroll>
        <div className={`${SETTINGS_CONTAINER} flex flex-col pt-2 md:flex-row md:items-start md:gap-6 md:pt-4 lg:gap-10`}>
          <nav
            aria-label="Settings"
            data-settings-rail
            className={`${phoneShowsCategory ? 'hidden' : 'flex'} flex-shrink-0 flex-col gap-3 bg-white pb-3 pt-2 md:sticky md:top-0 md:z-10 md:flex md:w-48 md:pb-8 lg:w-56`}
          >
            <SettingsSearchField inputRef={searchRef} query={query} onQueryChange={handleQueryChange} />

            <div
              className={`${normalizedQuery ? 'hidden md:flex' : 'flex'} flex-col divide-y divide-slate-100 border-y border-slate-100 md:gap-1 md:divide-y-0 md:border-y-0`}
              role="tablist"
              aria-label="Settings categories"
              aria-orientation="vertical"
            >
              {visibleCategories.map((category, index) => (
                <SettingsRailTab
                  key={category.id}
                  category={category}
                  selected={activeCategory === category.id}
                  focusable={(focusedCategory ?? activeCategory) === category.id}
                  tabRef={element => { tabRefs.current[category.id] = element; }}
                  onSelect={() => {
                    selectCategory(category.id);
                    setMobileCategoryOpen(true);
                  }}
                  onKeyDown={event => handleTabKeyDown(event, index)}
                />
              ))}
            </div>

          </nav>

          <div
            className={`${phoneShowsCategory || normalizedQuery ? 'block' : 'hidden'} min-w-0 max-w-2xl flex-1 pb-16 pt-4 md:block md:pt-2`}
            data-settings-pane
          >
            {normalizedQuery && (
              <div className="mb-4 [overflow-wrap:anywhere]">
                <h3 className="text-sm font-semibold text-ink">Search results</h3>
                <p className="mt-0.5 text-[13px] text-muted">
                  {searchResultCount} {searchResultCount === 1 ? 'section' : 'sections'} matching “{normalizedQuery}”
                </p>
              </div>
            )}

            {visibleCategories.map(category => (
              <SettingsCategoryPanel
                key={category.id}
                category={category}
                sections={sections.filter(section => section.category === category.id)}
                activeCategory={activeCategory}
                normalizedQuery={normalizedQuery}
                matchedSectionIds={matchedSectionIds}
                isReadOnly={isReadOnly}
              />
            ))}

            {normalizedQuery && searchResultCount === 0 && (
              <div className="border-t border-slate-200 px-6 py-12 text-center">
                <Search aria-hidden="true" className="mx-auto h-6 w-6 text-slate-300" />
                <h3 className="mt-3 text-sm font-medium text-slate-900">No settings found</h3>
                <p className="mt-1 text-[12px] text-slate-500">Try a different keyword or clear the search.</p>
                <button
                  type="button"
                  onClick={() => handleQueryChange('')}
                  className="ledger-control mt-4 px-3 py-1.5 text-sm font-medium hover:bg-slate-50 touch:min-h-11"
                >
                  Clear search
                </button>
              </div>
            )}
          </div>

          {!normalizedQuery && <SettingsInspector categoryId={activeCategoryDetails.id} label={activeCategoryDetails.label} />}
        </div>
      </div>
    </>
  );
};

export default SettingsNavigation;
