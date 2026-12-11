import { Plus, ScrollText, Target, Workflow } from 'lucide-react';
import { matchPath } from 'react-router-dom';

export const creationActions = [
  { id: 'task', label: 'New task', to: '/tasks/new', icon: Plus },
  { id: 'plan', label: 'New plan', to: '/studio/new', icon: ScrollText },
  { id: 'goal', label: 'New goal', to: '/goals?new=1', icon: Target },
  { id: 'automation', label: 'New automation', to: '/automations/new', icon: Workflow },
] as const;

// To-do creation opens the inline quick-add form instead of a route, so it
// sits outside the navigable list; the label matches the desktop New To-do.
export const todoCreationAction = { id: 'todo', label: 'New To-do' } as const;

// Match whole route segments, including detail pages, using router semantics.
// Add future sections here; unmatched pages keep task creation as the default.
const routeActions = [
  { path: '/plans/*', action: 'plan' },
  { path: '/studio/*', action: 'plan' },
  { path: '/goals/*', action: 'goal' },
  { path: '/automations/*', action: 'automation' },
] as const;

export function getCreationActions(pathname: string) {
  const primaryId = routeActions.find(route => matchPath(route.path, pathname))?.action ?? 'task';
  return {
    primary: creationActions.find(action => action.id === primaryId)!,
    secondary: creationActions.filter(action => action.id !== primaryId),
  };
}
