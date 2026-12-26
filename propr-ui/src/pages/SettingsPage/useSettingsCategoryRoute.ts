import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { REVIEW_PANEL_SIZE_ANCHOR, REVIEW_PANEL_SIZE_FIELD } from './settingsFieldJump';
import { DEFAULT_SETTINGS_CATEGORY, SETTINGS_CATEGORIES, type SettingsCategoryId } from './SettingsNavigation';

/** Retired category ids, kept so saved links keep landing nearby. */
const LEGACY_SETTINGS_CATEGORIES = new Map<string, SettingsCategoryId>([
  // The old horizontal layout's tab.
  ['automation', 'workflow'],
  // General held only usage tips and opt-ins, and became Experimental.
  ['general', 'experimental'],
]);

// A Map, not an object literal: `?tab=toString` must not resolve to an
// inherited Object.prototype member.
const settingsCategoryFrom = (value: string | null): SettingsCategoryId => {
  if (value === null) return DEFAULT_SETTINGS_CATEGORY;
  const legacy = LEGACY_SETTINGS_CATEGORIES.get(value);
  if (legacy) return legacy;
  return SETTINGS_CATEGORIES.some(category => category.id === value)
    ? value as SettingsCategoryId
    : DEFAULT_SETTINGS_CATEGORY;
};

export const useSettingsCategoryRoute = (): {
  activeCategory: SettingsCategoryId;
  onActiveCategoryChange(category: SettingsCategoryId, anchor?: string): void;
  /** The URL names a category, so phones open it directly instead of the category list. */
  openCategoryOnMobile: boolean;
  settingAnchor?: string;
} => {
  const { hash } = useLocation();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const activeCategory = settingsCategoryFrom(searchParams.get('tab'));

  const onActiveCategoryChange = (category: SettingsCategoryId, anchor?: string): void => {
    const next = new URLSearchParams(searchParams);
    if (category === DEFAULT_SETTINGS_CATEGORY) next.delete('tab');
    else next.set('tab', category);
    navigate({ search: next.toString(), hash: anchor ? `#${anchor}` : '' }, { replace: true });
  };

  return { activeCategory, onActiveCategoryChange, openCategoryOnMobile: searchParams.has('tab'), settingAnchor: hash === `#${REVIEW_PANEL_SIZE_ANCHOR}` ? REVIEW_PANEL_SIZE_FIELD : undefined };
};
