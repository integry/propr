import { createContext } from 'react';
import type { SettingsNavigationSection } from './SettingsNavigation';
import type { SettingsMatch } from './settingsSearch';

export const REVIEW_PANEL_SIZE_FIELD = 'ultrafix_review_panel_size';
export const REVIEW_PANEL_SIZE_ANCHOR = `setting-${REVIEW_PANEL_SIZE_FIELD}`;
export const SettingsFieldJumpContext = createContext<((fieldId: string) => boolean) | null>(null);

/** Resolve only a mounted, annotated setting in one of the viewer's sections. */
export function findSettingsField(panels: HTMLElement | null, sections: SettingsNavigationSection[], fieldId: string): SettingsMatch | null {
  const field = document.getElementById(fieldId);
  if (!field || !panels?.contains(field)) return null;
  const target = field.closest<HTMLElement>('[data-search-title]');
  const sectionId = target?.closest<HTMLElement>('[data-settings-section]')?.dataset.settingsSection;
  const section = sections.find(item => item.id === sectionId);
  if (!target || !section || !target.dataset.searchTitle) return null;
  return { target, section, title: target.dataset.searchTitle, detail: target.dataset.searchDetail || '', score: 100 };
}
