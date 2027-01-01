import type { ChangeEvent } from 'react';
import { getModelDisplayName } from '../../utils/modelDisplay';
import type { buildPlanGenerationOptions } from './modelSelectionHelpers';
import { SettingsCheckboxField, SettingsField } from './SettingsLayout';
import { SETTINGS_CONTROL } from './settingsStyles';

export function PlanReviewSettings({ settings, planGenerationOptions, onSettingChange }: {
  settings: { planner_peer_review_enabled: boolean; planner_peer_review_models: string[]; planner_peer_review_panel_size: number; planner_peer_review_max_cycles: number };
  planGenerationOptions: ReturnType<typeof buildPlanGenerationOptions>;
  onSettingChange: (event: ChangeEvent<HTMLSelectElement | HTMLInputElement>) => void;
}) {
  return <>
    <SettingsCheckboxField id="planner_peer_review_enabled" name="planner_peer_review_enabled"
      label="Enable plan peer review" checked={settings.planner_peer_review_enabled} onChange={onSettingChange}
      helperText="Review generated plans before they enter manual review or start deferred execution." />
    <SettingsField label="Plan reviewer models" htmlFor="planner_peer_review_models"
      helperText="Leave empty to use the Ultrafix reviewer pool or configured review model. Only distinct, identifiable physical models qualify; Dot and unverified routes are skipped.">
      <select multiple id="planner_peer_review_models" name="planner_peer_review_models" className={SETTINGS_CONTROL}
        value={settings.planner_peer_review_models} onChange={onSettingChange}>
        {planGenerationOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        {settings.planner_peer_review_models.filter(value => !planGenerationOptions.some(opt => opt.value === value))
          .map(value => <option key={value} value={value}>{getModelDisplayName(value.split(':').slice(1).join(':') || value)} (unavailable or unverified)</option>)}
      </select>
    </SettingsField>
    <SettingsField label="Reviewers per plan" htmlFor="planner_peer_review_panel_size">
      <select id="planner_peer_review_panel_size" name="planner_peer_review_panel_size" className={SETTINGS_CONTROL}
        value={settings.planner_peer_review_panel_size} onChange={onSettingChange}>
        {[1, 2, 3, 4, 5].map(size => <option key={size}>{size}</option>)}
      </select>
    </SettingsField>
    <SettingsField label="Maximum plan review cycles" htmlFor="planner_peer_review_max_cycles">
      <select id="planner_peer_review_max_cycles" name="planner_peer_review_max_cycles" className={SETTINGS_CONTROL}
        value={settings.planner_peer_review_max_cycles} onChange={onSettingChange}>
        {[1, 2, 3].map(size => <option key={size}>{size}</option>)}
      </select>
    </SettingsField>
  </>;
}
