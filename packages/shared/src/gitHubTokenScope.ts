import type { GithubAuthMode } from './githubAuthMode.js';

export interface GitHubTokenScope {
  kind: 'agent' | 'clone-transport';
  authMode: GithubAuthMode;
  permissions: Record<string, string>;
  /** Installation means the task requested no additional repository narrowing. */
  repositorySelection: 'installation' | 'selected';
  repositories: Array<{ id: number; fullName: string }>;
  droppedOptionalPermissions: string[];
  expiresAt: string | null;
}

export interface RecordedGitHubTokenScope extends GitHubTokenScope {
  recordedAt: string;
  /** Repositories omitted because the reader cannot see them or the view is bounded. */
  omittedRepositories: number;
  /** Optional task-detail ordinal, meaningful only within one response. */
  grantGroup?: number;
}
