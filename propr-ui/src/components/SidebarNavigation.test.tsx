import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { SidebarNavigation, type NavigationState } from './SidebarNavigation';

const state: NavigationState = {
  currentPath: '/plugins', desktop: false, hasAgents: true, hasRepos: true, hasTasks: true,
  taskCount: 0, goalCount: 0, generatingPlansCount: 0, unreadCount: null,
};
const renderSidebar = (canManagePlugins?: boolean) => render(
  <MemoryRouter>
    <SidebarNavigation state={state} permissions={{ canManageAgents: false, canManageMembers: false, canReadMcpLog: false, canManagePlugins }} />
  </MemoryRouter>,
);

describe('SidebarNavigation', () => {
  it('links Plugins for administrators who may manage plugins', () => {
    renderSidebar(true);
    expect(screen.getByRole('link', { name: /Plugins/ })).toHaveAttribute('href', '/plugins');
  });

  it.each([
    ['/tasks/run-1', 'Tasks'],
    ['/studio/draft-1', 'Plans'],
    ['/summaries/example', 'Repositories'],
  ])('marks only the owning destination of %s as current', (currentPath, destination) => {
    render(
      <MemoryRouter>
        <SidebarNavigation state={{ ...state, currentPath }} permissions={{ canManageAgents: true, canManageMembers: false, canReadMcpLog: false }} />
      </MemoryRouter>,
    );
    expect(screen.getAllByRole('link', { current: 'page' })).toEqual([screen.getByRole('link', { name: destination })]);
  });

  it('shows a discreet Feed unread dot with the full accessible count', () => {
    render(<MemoryRouter><SidebarNavigation state={{ ...state, unreadCount: 329 }} permissions={{ canManageAgents: false, canManageMembers: false, canReadMcpLog: false }} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Feed, 329 unread notifications' })).toHaveAttribute('href', '/inbox');
    expect(screen.getByTestId('feed-unread-dot')).toBeInTheDocument();
    expect(screen.queryByText('99+')).not.toBeInTheDocument();
  });

  it('hides Plugins from everyone else', () => {
    renderSidebar(false);
    expect(screen.queryByRole('link', { name: /Plugins/ })).not.toBeInTheDocument();
  });
});
