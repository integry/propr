import type { NextFunction, Request, Response } from 'express';
import type { Knex } from 'knex';
import { db } from '@propr/core';
import {
    INSTANCE_PERMISSIONS,
    parseBootstrapAdminUsernames,
    type AuthenticatedInstanceUser,
    type InstanceAuthorizationSource,
    type InstanceMemberSource,
    type InstancePermission,
    type InstanceRole
} from '@propr/shared';
import { DEMO_VIEWER_PERMISSIONS, isDemoMode } from './demoMode.js';
import type { GitHubUser } from './authTypes.js';
import { timeApiStage } from './apiPerformanceTiming.js';

export { INSTANCE_PERMISSIONS };
export type { InstancePermission, InstanceRole };

export interface InstanceAuthorization {
    role: InstanceRole;
    permissions: InstancePermission[];
    source: InstanceAuthorizationSource;
}

interface InstanceMemberRow {
    github_user_id: string;
    role: InstanceRole;
    source: InstanceMemberSource;
}

const ADMIN_PERMISSIONS: InstancePermission[] = [...INSTANCE_PERMISSIONS];

export function getBootstrapAdminUsernames(): string[] {
    return parseBootstrapAdminUsernames(process.env.PROPR_ADMIN_USERS);
}

export function isBootstrapAdmin(username: string): boolean {
    return getBootstrapAdminUsernames().includes(username.trim().toLowerCase());
}

export async function assertInstanceAdministratorConfigured(database: Knex = db): Promise<void> {
    if (isDemoMode() || getBootstrapAdminUsernames().length > 0) return;

    const durableAdmin = await database<InstanceMemberRow>('instance_members')
        .select('github_user_id')
        .where({ role: 'admin' })
        .first();
    if (durableAdmin) return;

    throw new Error(
        'No instance administrator is configured. Set PROPR_ADMIN_USERS to at least one GitHub username, '
        + 'start ProPR, and store that administrator role from Web UI > Access.'
    );
}

export async function resolveInstanceAuthorization(
    user: GitHubUser,
    database: Knex = db
): Promise<InstanceAuthorization> {
    if (isDemoMode()) {
        // A read-only viewer of every section. The role stays member so admin-role
        // surfaces backed by live installation state (instance storage) stay closed.
        return { role: 'member', permissions: [...DEMO_VIEWER_PERMISSIONS], source: 'demo' };
    }

    // Environment administrators do not require a database lookup. Besides
    // keeping the break-glass path independent of the database, this avoids an
    // authorization query on every request made by a bootstrap installation
    // administrator.
    if (isBootstrapAdmin(user.username)) {
        return { role: 'admin', permissions: [...ADMIN_PERMISSIONS], source: 'bootstrap' };
    }

    return readDurableInstanceAuthorization(user.id, database);
}

/** Internal exact-ID lookup without bootstrap username or session fallbacks. */
export async function resolveDurableInstanceAuthorization(
    githubUserId: string,
    database: Knex = db
): Promise<InstanceAuthorization> {
    if (!/^[1-9][0-9]*$/.test(githubUserId)) return { role: 'member', permissions: [], source: 'implicit' };
    return readDurableInstanceAuthorization(githubUserId, database);
}

async function readDurableInstanceAuthorization(
    githubUserId: string,
    database: Knex
): Promise<InstanceAuthorization> {
    // Keep this single primary-key lookup uncached so demotions and removals
    // take effect on the next request.
    const member = await timeApiStage('authorization.role-query', () =>
        database<InstanceMemberRow>('instance_members')
            .select('github_user_id', 'role', 'source')
            .where({ github_user_id: githubUserId })
            .first()
    );
    if (member) {
        const permissions = member.role === 'admin' ? [...ADMIN_PERMISSIONS] : [];
        return { role: member.role, permissions, source: member.source };
    }
    return { role: 'member', permissions: [], source: 'implicit' };
}

export async function resolveAuthorization(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (!req.user) {
        res.status(401).json({ error: 'Authentication required' });
        return;
    }
    try {
        req.authorization = await resolveInstanceAuthorization(req.user);
        next();
    } catch (error) {
        console.error('Failed to resolve instance authorization:', error);
        res.status(500).json({ error: 'Failed to resolve instance authorization' });
    }
}

// Permission checks stay importable without the database (route tables, OpenAPI generation).
export { hasPermission, requirePermission } from './permissionCheck.js';

export type AuthenticatedUserResponse = AuthenticatedInstanceUser;

export function authenticatedUserResponse(
    user: GitHubUser,
    authorization: InstanceAuthorization
): AuthenticatedUserResponse {
    return {
        id: user.id,
        login: user.login,
        username: user.username,
        // GitHub accounts without a public profile name report no display name;
        // fall back to the login so the field is always a usable label.
        displayName: user.displayName || user.login || user.username,
        email: user.email,
        avatarUrl: user.avatarUrl,
        role: authorization.role,
        permissions: [...authorization.permissions],
        authorizationSource: authorization.source
    };
}
