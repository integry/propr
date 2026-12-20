import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { describe, expect, test, vi } from 'vitest';
import SettingsNavigation, {
  type SettingsNavigationSection
} from './SettingsNavigation';
import { useSettingsCategoryRoute } from './useSettingsCategoryRoute';
import { matchesSettingsSearch } from './settingsSearch';

const sections: SettingsNavigationSection[] = [
  {
    id: 'model-selection',
    category: 'models',
    searchText: 'implementation model reasoning',
    content: <p>Model controls</p>
  },
  {
    id: 'merge-rules',
    category: 'workflow',
    searchText: 'automatically resolve merge conflicts',
    content: <p>Merge controls</p>
  },
  {
    id: 'agent-network',
    category: 'sandbox',
    searchText: 'egress proxy allowed hosts',
    content: <p>Network controls</p>
  },
  {
    id: 'usage-tips',
    category: 'experimental',
    searchText: 'usage tips documentation',
    content: <p>Tip controls</p>
  },
  {
    id: 'visual-previews',
    category: 'integrations',
    searchText: 'GitHub screenshot upload token',
    content: <p>Preview controls</p>
  },
  {
    id: 'personal-notifications',
    category: 'notifications',
    searchText: 'browser push inbox quiet hours timezone',
    content: <p>Notification controls</p>
  }
];

/** What an administrator sees: the Maintenance category has sections. */
const adminSections: SettingsNavigationSection[] = [
  ...sections,
  {
    id: 'instance-storage',
    category: 'maintenance',
    searchText: 'instance data database export repository cache cleanup',
    content: <p>Instance data controls</p>
  },
  {
    id: 'maintenance',
    category: 'maintenance',
    searchText: 'held follow-ups handoff release resume',
    content: <p>Held follow-up controls</p>
  }
];

const RoutedSettingsNavigation = ({ settingsSections = sections }: { settingsSections?: SettingsNavigationSection[] }) => {
  const categoryRoute = useSettingsCategoryRoute();
  const location = useLocation();
  const navigate = useNavigate();
  return <>
    <button type="button" onClick={() => navigate('/settings?flow=desktop&tab=notifications')}>
      Open notification settings
    </button>
    <output data-testid="settings-location">{location.search}</output>
    <SettingsNavigation sections={settingsSections} {...categoryRoute} />
  </>;
};

describe('SettingsNavigation', () => {
  test('lists the settings domains in a vertical rail beside a constrained reading pane', () => {
    const { container } = render(<SettingsNavigation sections={adminSections} />);

    const rail = screen.getByRole('tablist', { name: 'Settings categories' });
    expect(rail).toHaveAttribute('aria-orientation', 'vertical');
    expect(rail).toHaveClass('flex-col');
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual([
      'AI models & reasoning',
      'Workflow & PR rules',
      'Ultrafix & escalation',
      'Sandbox & network',
      'Agent extensions & packages',
      'Integrations & MCP',
      'Notifications',
      'Maintenance',
      'Experimental',
    ]);
    // Rail items carry no count pill: a number beside an item reads as an alert.
    for (const tab of screen.getAllByRole('tab')) expect(tab.textContent).not.toMatch(/\d/);

    // The first category opens by default.
    const modelsTab = screen.getByRole('tab', { name: 'AI models & reasoning' });
    expect(modelsTab).toHaveAttribute('aria-selected', 'true');
    expect(modelsTab).toHaveClass('md:bg-teal-50', 'md:text-teal-700');
    expect(screen.getByText('Model controls')).toBeVisible();
    expect(screen.getByText('Tip controls')).not.toBeVisible();
    expect(screen.getByRole('navigation', { name: 'Settings' })).toContainElement(
      screen.getByRole('searchbox', { name: 'Search settings' })
    );

    // The reading pane is held to max-w-2xl and blocks stay flat — no card.
    const pane = container.querySelector('[data-settings-pane]');
    expect(pane).toHaveClass('max-w-2xl');
    expect(container.querySelector('[data-settings-section="model-selection"]')).not.toHaveClass('rounded-lg', 'border', 'shadow-sm');

    // The rail names the open domain, so the pane does not repeat it as a heading.
    expect(screen.queryByRole('heading', { name: 'AI models & reasoning' })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Sandbox & network' }));
    expect(screen.getByRole('tab', { name: 'Sandbox & network' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Network controls')).toBeVisible();
    expect(screen.getByText('Model controls')).not.toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Sandbox & network' })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Experimental' }));
    expect(screen.getByText('Tip controls')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Experimental' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Sandbox & network' })).toBeNull();
  });

  test('drills into a category on phones and returns to the category list', () => {
    const { container } = render(<SettingsNavigation sections={sections} header={<h2>Settings</h2>} />);
    const rail = container.querySelector('[data-settings-rail]');
    const pane = container.querySelector('[data-settings-pane]');

    // Screen 1: the category list, each row with a chevron; no form yet.
    expect(rail).not.toHaveClass('hidden');
    expect(pane).toHaveClass('hidden', 'md:block');
    expect(screen.queryByRole('button', { name: 'Back to Settings' })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Sandbox & network' }));
    // Screen 2: the category under a back button; the list and page title step aside.
    expect(rail).toHaveClass('hidden', 'md:flex');
    expect(pane).toHaveClass('block');
    expect(container.querySelector('[data-settings-header]')).toHaveClass('hidden', 'md:block');
    expect(container.querySelector('[data-settings-mobile-header]')).toHaveTextContent('Sandbox & network');

    fireEvent.click(screen.getByRole('button', { name: 'Back to Settings' }));
    expect(rail).not.toHaveClass('hidden');
    expect(pane).toHaveClass('hidden');
    expect(screen.getByRole('tab', { name: 'Sandbox & network' })).toHaveAttribute('aria-selected', 'true');
  });

  test('returns a phone to the category list when its search is cleared', () => {
    const { container } = render(<SettingsNavigation sections={sections} header={<h2>Settings</h2>} />);
    const rail = container.querySelector('[data-settings-rail]');
    // A category was opened earlier, for instance on a wider window.
    fireEvent.click(screen.getByRole('tab', { name: 'Sandbox & network' }));

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: 'egress' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear settings search' }));
    expect(rail).not.toHaveClass('hidden');
    expect(screen.queryByRole('button', { name: 'Back to Settings' })).toBeNull();
  });

  test('a search started inside a routed category also clears back to the list', () => {
    const { container } = render(<SettingsNavigation sections={sections} activeCategory="notifications" openCategoryOnMobile />);
    expect(screen.getByRole('button', { name: 'Back to Settings' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: 'quiet' } });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: '' } });
    expect(container.querySelector('[data-settings-rail]')).not.toHaveClass('hidden');
    expect(screen.queryByRole('button', { name: 'Back to Settings' })).toBeNull();
  });

  test('announces the opened category outside the rail phones hide', () => {
    const { container } = render(<SettingsNavigation sections={sections} activeCategory="notifications" openCategoryOnMobile />);
    const rail = container.querySelector('[data-settings-rail]');
    expect(rail).toHaveClass('hidden');
    const announcement = container.querySelector('[aria-live="polite"]');
    expect(announcement).toHaveTextContent('Notifications settings selected.');
    expect(rail).not.toContainElement(announcement as HTMLElement);
  });

  test('explains inert controls in the phone category header in demo mode', () => {
    const view = render(<SettingsNavigation sections={sections} activeCategory="workflow" openCategoryOnMobile isReadOnly />);
    expect(view.container.querySelector('[data-settings-mobile-header]')).toHaveTextContent('Demo mode is read-only.');

    view.rerender(<SettingsNavigation sections={sections} activeCategory="workflow" openCategoryOnMobile />);
    expect(view.container.querySelector('[data-settings-mobile-header]')).not.toHaveTextContent('read-only');
  });

  test('opens a routed category directly on phones', () => {
    render(<SettingsNavigation sections={sections} activeCategory="notifications" openCategoryOnMobile />);
    expect(screen.getByRole('button', { name: 'Back to Settings' })).toBeInTheDocument();
  });

  test('explains the open category in the inspector, and steps aside for search results', () => {
    render(<SettingsNavigation sections={sections} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Sandbox & network' }));
    const inspector = screen.getByRole('complementary', { name: 'About Sandbox & network' });
    expect(inspector).toHaveClass('hidden', '2xl:block');
    expect(inspector).toHaveTextContent('per-run proxy');
    expect(inspector.querySelector('a[href$="#restricted-network-mode"]')).toHaveAttribute('target', '_blank');

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: 'egress' } });
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  test('closes every block but the last with its own rule', () => {
    const { container } = render(
      <SettingsNavigation
        sections={[
          { id: 'first', category: 'models', searchText: 'first', content: <p>First</p> },
          { id: 'second', category: 'models', searchText: 'second', content: <p>Second</p> },
        ]}
      />
    );
    expect(container.querySelector('[data-settings-section="first"]')).toHaveClass('mb-8', 'border-b', 'pb-8');
    expect(container.querySelector('[data-settings-section="second"]')).not.toHaveClass('border-b');

    // A search shows links rather than exposing the editable blocks.
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: 'first' } });
    expect(container.querySelector('[data-settings-section="first"]')).not.toBeVisible();
    expect(screen.getByRole('button', { name: /AI models & reasoning › First/ })).toBeVisible();
  });

  test('moves between rail items with the arrow keys', () => {
    render(<SettingsNavigation sections={sections} />);
    const models = screen.getByRole('tab', { name: 'AI models & reasoning' });
    models.focus();

    fireEvent.keyDown(models, { key: 'ArrowDown' });
    expect(screen.getByRole('tab', { name: 'Workflow & PR rules' })).toHaveFocus();
    expect(screen.getByText('Merge controls')).toBeVisible();

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Workflow & PR rules' }), { key: 'End' });
    expect(screen.getByRole('tab', { name: 'Experimental' })).toHaveAttribute('aria-selected', 'true');

    // The hidden Maintenance category is skipped: Notifications sits just above Experimental.
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Experimental' }), { key: 'ArrowUp' });
    expect(screen.getByRole('tab', { name: 'Notifications' })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('tab', { name: 'Notifications' }), { key: 'End' });
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Experimental' }), { key: 'ArrowDown' });
    expect(screen.getByRole('tab', { name: 'AI models & reasoning' })).toHaveFocus();
  });

  test('on phones the arrow keys move through the category list without opening a category', () => {
    const innerWidth = window.innerWidth;
    window.innerWidth = 375;
    try {
      const { container } = render(
        <MemoryRouter initialEntries={['/settings']}>
          <RoutedSettingsNavigation />
        </MemoryRouter>
      );
      const rail = container.querySelector('[data-settings-rail]');
      const models = screen.getByRole('tab', { name: 'AI models & reasoning' });
      models.focus();

      fireEvent.keyDown(models, { key: 'ArrowDown' });
      const workflow = screen.getByRole('tab', { name: 'Workflow & PR rules' });
      expect(workflow).toHaveFocus();
      expect(rail).not.toHaveClass('hidden');
      expect(screen.getByTestId('settings-location')).toHaveTextContent(/^$/);
      expect(models).toHaveAttribute('aria-selected', 'true');
      // The focused row is the list's Tab stop, so leaving and returning lands on it.
      expect(workflow).toHaveAttribute('tabindex', '0');
      expect(models).toHaveAttribute('tabindex', '-1');

      fireEvent.keyDown(workflow, { key: 'End' });
      fireEvent.keyDown(screen.getByRole('tab', { name: 'Experimental' }), { key: 'ArrowUp' });
      const notifications = screen.getByRole('tab', { name: 'Notifications' });
      expect(notifications).toHaveFocus();
      expect(rail).not.toHaveClass('hidden');

      // Enter or Space activates the button, which opens the category and routes to it.
      fireEvent.click(notifications);
      expect(screen.getByTestId('settings-location')).toHaveTextContent('?tab=notifications');
      expect(rail).toHaveClass('hidden');
      expect(container.querySelector('[data-settings-mobile-header]')).toHaveTextContent('Notifications');
    } finally {
      window.innerWidth = innerWidth;
    }
  });

  test('selects a routed category and reports tab changes to routing state', () => {
    const onActiveCategoryChange = vi.fn();
    const view = render(
      <SettingsNavigation
        sections={sections}
        activeCategory="notifications"
        onActiveCategoryChange={onActiveCategoryChange}
      />
    );

    expect(screen.getByRole('tab', { name: /Notifications/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Notification controls')).toBeVisible();

    view.rerender(
      <SettingsNavigation
        sections={sections}
        activeCategory="workflow"
        onActiveCategoryChange={onActiveCategoryChange}
      />
    );
    expect(screen.getByText('Merge controls')).toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: /Notifications/ }));
    expect(onActiveCategoryChange).toHaveBeenCalledWith('notifications');
  });

  test('opens the old Automation tab links on Workflow & PR rules', () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=automation']}>
        <RoutedSettingsNavigation />
      </MemoryRouter>
    );
    expect(screen.getByRole('tab', { name: 'Workflow & PR rules' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Merge controls')).toBeVisible();
  });

  test.each(['toString', 'constructor', '__proto__', 'hasOwnProperty'])(
    'falls back to the default category for the inherited object key ?tab=%s',
    (tab) => {
      render(
        <MemoryRouter initialEntries={[`/settings?tab=${tab}`]}>
          <RoutedSettingsNavigation />
        </MemoryRouter>
      );
      expect(screen.getByRole('tab', { name: 'AI models & reasoning' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('Model controls')).toBeVisible();
      expect(screen.getByRole('complementary', { name: 'About AI models & reasoning' })).toBeInTheDocument();
    }
  );

  test('opens old ?tab=general links on Experimental', () => {
    render(
      <MemoryRouter initialEntries={['/settings?tab=general']}>
        <RoutedSettingsNavigation />
      </MemoryRouter>
    );
    expect(screen.getByRole('tab', { name: 'Experimental' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Tip controls')).toBeVisible();
    expect(screen.getByRole('complementary', { name: 'About Experimental' })).toHaveTextContent('Nothing here changes how agents run.');
  });

  test('lists instance data, then held follow-ups, under Maintenance', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/settings?tab=maintenance']}>
        <RoutedSettingsNavigation settingsSections={adminSections} />
      </MemoryRouter>
    );
    expect(screen.getByRole('tab', { name: 'Maintenance' })).toHaveAttribute('aria-selected', 'true');
    const panel = container.querySelector('#settings-panel-maintenance')!;
    expect([...panel.querySelectorAll('[data-settings-section]')].map(section => section.getAttribute('data-settings-section')))
      .toEqual(['instance-storage', 'maintenance']);
    expect(screen.getByText('Instance data controls')).toBeVisible();
    expect(screen.getByText('Held follow-up controls')).toBeVisible();
    expect(container.querySelector('#settings-panel-integrations [data-settings-section="instance-storage"]')).toBeNull();
    expect(container.querySelector('#settings-panel-workflow [data-settings-section="maintenance"]')).toBeNull();
  });

  test('hides Maintenance from a viewer with nothing in it, and sends its links to the default category', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/settings?tab=maintenance']}>
        <RoutedSettingsNavigation />
      </MemoryRouter>
    );
    expect(screen.queryByRole('tab', { name: 'Maintenance' })).toBeNull();
    expect(container.querySelector('#settings-panel-maintenance')).toBeNull();
    expect(screen.getAllByRole('tab')).toHaveLength(8);
    expect(screen.getByRole('tab', { name: 'AI models & reasoning' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Model controls')).toBeVisible();
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent('AI models & reasoning settings selected.');
  });

  test('finds the moved sections by search under their new category', () => {
    render(<SettingsNavigation sections={adminSections} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Workflow & PR rules' }));
    const search = screen.getByRole('searchbox', { name: 'Search settings' });

    fireEvent.change(search, { target: { value: 'cache cleanup' } });
    expect(screen.getByText('Instance data controls')).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Maintenance › Instance storage' })).toBeVisible();

    fireEvent.change(search, { target: { value: 'held follow-ups' } });
    expect(screen.getByText('Held follow-up controls')).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Maintenance › Maintenance' })).toBeVisible();

    fireEvent.change(search, { target: { value: 'usage tips' } });
    expect(screen.getByText('Tip controls')).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Experimental › Usage tips' })).toBeVisible();

    // Opening the category a result came from shows it there.
    fireEvent.click(screen.getByRole('tab', { name: 'Maintenance' }));
    expect(screen.getByText('Instance data controls')).toBeVisible();
    expect(screen.getByText('Held follow-up controls')).toBeVisible();
  });

  test('reacts to a notification route while another settings tab is open', () => {
    render(
      <MemoryRouter initialEntries={['/settings?flow=desktop&tab=automation']}>
        <RoutedSettingsNavigation />
      </MemoryRouter>
    );
    expect(screen.getByText('Merge controls')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Open notification settings' }));
    expect(screen.getByRole('tab', { name: /Notifications/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Notification controls')).toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: 'Sandbox & network' }));
    expect(screen.getByTestId('settings-location')).toHaveTextContent('?flow=desktop&tab=sandbox');

    fireEvent.click(screen.getByRole('tab', { name: 'AI models & reasoning' }));
    expect(screen.getByTestId('settings-location')).toHaveTextContent('?flow=desktop');
    expect(screen.getByTestId('settings-location')).not.toHaveTextContent('tab=');
  });

  test('searches every category and restores the selected tab when cleared', () => {
    render(<SettingsNavigation sections={sections} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Workflow & PR rules' }));

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), {
      target: { value: 'quiet hours' }
    });

    expect(screen.getByText('Notification controls')).not.toBeVisible();
    expect(screen.getByText('Merge controls')).not.toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('1 result matching “quiet hours”');
    // Results mix categories, so each group names where its match lives.
    expect(screen.getByRole('button', { name: 'Notifications › Personal notifications' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Clear settings search' }));

    expect(screen.getByText('Merge controls')).toBeVisible();
    expect(screen.getByText('Notification controls')).not.toBeVisible();
  });

  test('shows an actionable empty state for unmatched keywords', () => {
    render(<SettingsNavigation sections={sections} />);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), {
      target: { value: 'does-not-exist' }
    });

    expect(screen.getByText('No settings found')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByText('Model controls')).toBeVisible();
  });

  test('matches every word case-insensitively', () => {
    expect(matchesSettingsSearch(sections[1], 'MERGE conflicts')).toBe(true);
    expect(matchesSettingsSearch(sections[1], 'merge notifications')).toBe(false);
  });

  test('keeps navigation enabled while disabling settings in read-only mode', () => {
    render(
      <SettingsNavigation
        sections={[{
          id: 'model-selection',
          category: 'models',
          searchText: 'model',
          content: <input aria-label="Model setting" />
        }]}
        isReadOnly
      />
    );

    expect(screen.getByRole('searchbox', { name: 'Search settings' })).toBeEnabled();
    expect(screen.getByRole('tab', { name: 'Workflow & PR rules' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Model setting' })).toBeDisabled();
  });
});
