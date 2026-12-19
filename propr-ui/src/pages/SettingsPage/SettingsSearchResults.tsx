import { useEffect, useState, type RefObject } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import type { SettingsNavigationSection } from './SettingsNavigation';
import { findSettingsMatches, type SettingsMatch } from './settingsSearch';

interface Props {
  panels: RefObject<HTMLDivElement | null>;
  sections: SettingsNavigationSection[];
  query: string;
  categoryNames: ReadonlyMap<string, string>;
  onSelect(match: SettingsMatch): void;
  onClear(): void;
}

export default function SettingsSearchResults({ panels, sections, query, categoryNames, onSelect, onClear }: Props) {
  const [results, setResults] = useState<SettingsMatch[]>([]);
  useEffect(() => {
    const root = panels.current;
    if (!root) return;
    const update = () => setResults(findSettingsMatches(root, sections, query));
    update();
    // A permission response or feature flag can add or remove a field while search is open.
    const observer = new MutationObserver(update);
    observer.observe(root, { subtree: true, childList: true, attributes: true,
      attributeFilter: ['hidden', 'aria-hidden', 'open', 'data-search-title', 'data-search-detail'] });
    return () => observer.disconnect();
  }, [panels, sections, query]);

  return (
    <section aria-label="Search results" className="[overflow-wrap:anywhere]">
      <h3 className="text-sm font-semibold text-ink">Search results</h3>
      <p role="status" className="mb-3 mt-0.5 text-[13px] text-muted">
        {results.length} {results.length === 1 ? 'result' : 'results'} matching “{query}”
      </p>
      {results.length ? (
        <ul className="divide-y divide-slate-100 border-y border-slate-200">
          {results.map(({ title, group, detail, section }, index) => (
            <li key={`${section.id}:${title}:${index}`}>
              <button type="button" aria-label={[categoryNames.get(section.category), group, title].filter(Boolean).join(' › ')} onClick={() => onSelect(results[index])}
                className="flex min-h-11 w-full items-center gap-3 rounded-sm px-2 py-3 text-left hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-700">
                <span className="min-w-0 flex-1">
                  <span className="block text-xs text-muted">{categoryNames.get(section.category)}{group && ` › ${group}`}</span>
                  <span className="block text-sm font-semibold text-ink">{title}</span>
                  {detail && <span className="mt-0.5 block text-[13px] text-muted">{detail}</span>}
                </span>
                <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="border-t border-slate-200 px-6 py-12 text-center">
          <Search aria-hidden="true" className="mx-auto h-6 w-6 text-slate-300" />
          <h3 className="mt-3 text-sm font-medium text-slate-900">No settings found</h3>
          <p className="mt-1 text-[12px] text-slate-500">Try a different keyword or clear the search.</p>
          <button type="button" onClick={onClear} className="ledger-control mt-4 px-3 py-1.5 text-sm font-medium hover:bg-slate-50 touch:min-h-11">
            Clear search
          </button>
        </div>
      )}
    </section>
  );
}
