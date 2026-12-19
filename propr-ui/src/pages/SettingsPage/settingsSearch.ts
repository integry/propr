import type { SettingsNavigationSection } from './SettingsNavigation';

export interface SettingsMatch {
  title: string;
  detail: string;
  group?: string;
  target: HTMLElement;
  section: SettingsNavigationSection;
  score: number;
}

const normalize = (text: string): string => text.toLowerCase().replace(/[-_]/g, ' ')
  .replace(/\bpull requests?\b/g, 'pr').replace(/\blabels\b/g, 'label').replace(/\s+/g, ' ').trim();

const matches = (text: string, terms: string[]): boolean => terms.every(term => text.includes(term));

export function matchesSettingsSearch(section: SettingsNavigationSection, query: string): boolean {
  return matches(normalize(`${section.id} ${section.searchText}`), normalize(query).split(' '));
}

function matchTarget(target: HTMLElement, section: SettingsNavigationSection, phrase: string, terms: string[]): SettingsMatch | null {
  const title = target.dataset.searchTitle!;
  const detail = target.dataset.searchDetail || '';
  const group = target.parentElement?.closest<HTMLElement>('[data-search-group]')?.dataset.searchTitle;
  const name = normalize(title);
  const score = name === phrase ? 100 : matches(name, terms) ? 80 :
    matches(normalize(`${group ?? ''} ${title} ${detail}`), terms) ? 50 : 0;
  return score ? { title, detail, group, target, section, score } : null;
}

/** Read only annotated titles and explanatory copy, never field values, option lists or credentials. */
export function findSettingsMatches(panels: HTMLElement, sections: SettingsNavigationSection[], query: string): SettingsMatch[] {
  const phrase = normalize(query);
  if (!phrase) return [];
  const terms = phrase.split(' ');
  const byId = new Map(sections.map(section => [section.id, section]));
  const found: SettingsMatch[] = [];
  for (const block of panels.querySelectorAll<HTMLElement>('[data-settings-section]')) {
    const section = byId.get(block.dataset.settingsSection!);
    // Permission checks inside a component may render nothing even when the block exists.
    if (!section || !block.firstElementChild?.firstElementChild) continue;
    const annotated = [...block.querySelectorAll<HTMLElement>('[data-search-title]')];
    const items = annotated.filter(item => {
      // Ignore the outer hidden tab panel, but respect visibility *inside* the settings block.
      const hidden = item.closest('[hidden], [aria-hidden="true"], details:not([open])');
      return !hidden || !block.contains(hidden);
    });
    if (annotated.length && !items.length) continue;
    const direct: SettingsMatch[] = [];
    for (const target of items) {
      const match = matchTarget(target, section, phrase, terms);
      if (match) direct.push(match);
    }
    // When the whole group matches, don't repeat each of its children solely because they share that heading.
    const groups = direct.filter(match => match.target.hasAttribute('data-search-group'));
    const hits = direct.filter(match => !groups.some(group => group !== match && group.target.contains(match.target) &&
      group.score >= match.score));
    if (hits.length) found.push(...hits);
    else if (matchesSettingsSearch(section, query)) {
      // Preserve curated synonyms (e.g. "egress") without expanding an entire form into search.
      const headings = items.filter(item => item.hasAttribute('data-search-group'));
      const target = headings.length === 1 ? headings[0] : block;
      const name = section.id.replace(/-/g, ' ');
      found.push({ title: target.dataset.searchTitle || name[0].toUpperCase() + name.slice(1),
        detail: target.dataset.searchDetail || '', target, section, score: 10 });
    }
  }
  return found.sort((a, b) => b.score - a.score);
}

/** Reading a result must never activate a checkbox, submit a form, or bypass a disabled fieldset. */
export function focusSettingsMatch(target: HTMLElement) {
  const controls = [...target.querySelectorAll<HTMLElement>('input:not([type="hidden"]), select, textarea')]
    .filter(field => !field.matches(':disabled') && !field.closest('[hidden], [aria-hidden="true"], details:not([open])'));
  const focus = controls.length === 1 ? controls[0] : target;
  if (focus === target) focus.tabIndex = -1;
  focus.focus({ preventScroll: true });
  target.scrollIntoView?.({ block: 'center' });
}
