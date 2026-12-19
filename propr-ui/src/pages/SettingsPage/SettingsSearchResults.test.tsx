import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import SettingsNavigation, { type SettingsNavigationSection } from './SettingsNavigation';
import { SettingsField, SettingsSection } from './SettingsLayout';

const sections: SettingsNavigationSection[] = [
  { id: 'models', category: 'models', searchText: 'summary aliases', content: <SettingsSection title="Review">
    <SettingsField label="Summary" htmlFor="summary" helperText="Generate a short PR label.">
      <input id="summary" defaultValue="not-a-search-keyword" />
    </SettingsField>
  </SettingsSection> },
  { id: 'workflow-label', category: 'workflow', searchText: '', content: <SettingsSection title="PR rules">
    <SettingsField label="PR label" htmlFor="pr-label"><input id="pr-label" defaultValue="configured" /></SettingsField>
  </SettingsSection> },
  { id: 'forbidden', category: 'maintenance', searchText: 'secret-only', content: null },
  { id: 'paused', category: 'experimental', searchText: 'unavailable-feature', content:
    <div hidden><SettingsSection title="Unavailable feature"><p>Not active</p></SettingsSection></div> },
];

const query = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } });

test('ranks the exact field above helper-copy matches, focuses it on open and retains drafts', () => {
  render(<SettingsNavigation sections={sections} />);
  fireEvent.change(screen.getByLabelText('Summary'), { target: { value: 'my draft' } });
  query('pull request labels');
  const results = within(screen.getByRole('region', { name: 'Search results' })).getAllByRole('button');
  expect(results.map(button => button.getAttribute('aria-label'))).toEqual([
    'Workflow & PR rules › PR rules › PR label', 'AI models & reasoning › Review › Summary',
  ]);
  fireEvent.click(results[0]);
  expect(screen.getByRole('group', { name: 'Setting: PR label' })).toHaveFocus();
  expect(screen.getByLabelText('PR label')).toHaveValue('configured');
  fireEvent.click(screen.getByRole('tab', { name: 'AI models & reasoning' }));
  expect(screen.getByLabelText('Summary')).toHaveValue('my draft');
});

test('excludes unavailable sections and input values, and never enables a read-only control', () => {
  render(<SettingsNavigation sections={sections} isReadOnly />);
  for (const value of ['not-a-search-keyword', 'secret-only', 'unavailable feature']) {
    query(value);
    expect(screen.getByRole('heading', { name: 'No settings found' })).toBeVisible();
  }
  query('PR label');
  fireEvent.click(screen.getByRole('button', { name: 'Workflow & PR rules › PR rules › PR label' }));
  expect(screen.getByLabelText('PR label')).toBeDisabled();
  expect(screen.getByLabelText('PR label')).not.toHaveFocus();
  expect(document.activeElement).toHaveAttribute('data-search-title', 'PR label');
});
