import { useContext } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { test, expect } from 'vitest';
import SettingsNavigation, { type SettingsNavigationSection } from './SettingsNavigation';
import { SettingsFieldJumpContext, REVIEW_PANEL_SIZE_ANCHOR, REVIEW_PANEL_SIZE_FIELD } from './settingsFieldJump';
import { SettingsField } from './SettingsLayout';
import { useSettingsCategoryRoute } from './useSettingsCategoryRoute';

const RoutedSettingsNavigation = ({ settingsSections }: { settingsSections: SettingsNavigationSection[] }) => {
  const categoryRoute = useSettingsCategoryRoute();
  const location = useLocation();
  return <><output data-testid="settings-location">{location.search}{location.hash}</output><SettingsNavigation sections={settingsSections} {...categoryRoute} /></>;
};
const JumpExample = () => {
  const jump = useContext(SettingsFieldJumpContext);
  return <button type="button" onClick={() => jump?.(REVIEW_PANEL_SIZE_FIELD)}>Reviewers per cycle settings</button>;
};

const jumpSections: SettingsNavigationSection[] = [
  { id: 'models', category: 'models', searchText: '', content: <JumpExample /> },
  { id: 'ultrafix', category: 'ultrafix', searchText: '', content: <SettingsField label="Reviewers per cycle" htmlFor={REVIEW_PANEL_SIZE_FIELD} anchorId={REVIEW_PANEL_SIZE_ANCHOR}><select id={REVIEW_PANEL_SIZE_FIELD} defaultValue="1"><option value="1">1 reviewer</option></select></SettingsField> },
];

test('direct setting jump opens the owning routed category and focuses the non-editable field wrapper', () => {
  render(<MemoryRouter initialEntries={['/settings?flow=desktop']}><RoutedSettingsNavigation settingsSections={jumpSections}/></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Reviewers per cycle settings' }));
  expect(screen.getByTestId('settings-location')).toHaveTextContent('?flow=desktop&tab=ultrafix#setting-ultrafix_review_panel_size');
  expect(screen.getByRole('group', { name: 'Setting: Reviewers per cycle' })).toHaveFocus();
  expect(screen.getByLabelText('Reviewers per cycle')).toHaveValue('1');
});

test('a direct reviewers-per-cycle anchor focuses the exact field in its category', () => {
  render(<MemoryRouter initialEntries={['/settings?tab=ultrafix#setting-ultrafix_review_panel_size']}><RoutedSettingsNavigation settingsSections={jumpSections}/></MemoryRouter>);
  expect(screen.getByRole('group', { name: 'Setting: Reviewers per cycle' })).toHaveFocus();
  expect(screen.getByLabelText('Reviewers per cycle')).toHaveValue('1');
});

test('changing category normally clears the field anchor while preserving unrelated query parameters', () => {
  render(<MemoryRouter initialEntries={['/settings?flow=desktop&tab=ultrafix#setting-ultrafix_review_panel_size']}><RoutedSettingsNavigation settingsSections={jumpSections}/></MemoryRouter>);
  expect(screen.getByRole('group', { name: 'Setting: Reviewers per cycle' })).toHaveFocus();
  fireEvent.click(screen.getByRole('tab', { name: 'AI models & reasoning' }));
  expect(screen.getByTestId('settings-location')).toHaveTextContent(/^\?flow=desktop$/);
});
