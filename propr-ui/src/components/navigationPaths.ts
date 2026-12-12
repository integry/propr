// A section owns its subpages in both the sidebar and the mobile menu.
export function isNavigationItemActive(currentPath: string, itemPath: string): boolean {
  // Dashboard should only be active on exact match.
  if (itemPath === '/') return currentPath === '/';

  // Plans also owns studio routes.
  if (itemPath === '/plans') {
    return currentPath === '/plans' || currentPath.startsWith('/plans/') || currentPath.startsWith('/studio');
  }

  // Repository content browsing includes summaries routes.
  if (itemPath === '/repositories') {
    return currentPath === '/repositories' || currentPath.startsWith('/repositories/') || currentPath.startsWith('/summaries');
  }

  return currentPath === itemPath || currentPath.startsWith(itemPath + '/');
}
