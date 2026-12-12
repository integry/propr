import type { Request, RequestHandler, Response } from 'express';
import type { RouteEntry } from '../routeRegistry.js';
import { requireManageRuntime } from '../permissionGuards.js';
import { checkScopedAgentToken, isScopedTokenRepository } from '../services/scopedTokenPreflight.js';

export function createScopedTokenPreflightHandler(check = checkScopedAgentToken) {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    const repository: unknown = req.body?.repository;
    if (!isScopedTokenRepository(repository)) {
      res.status(400).json({ code: 'INVALID_REPOSITORY', message: 'Use a GitHub repository in owner/name form.' });
      return;
    }
    try {
      res.json(await check(repository));
    } catch {
      // An unexpected provider error may contain credentials. Never forward it.
      res.status(500).json({ error: 'Could not complete the scoped GitHub token preflight.' });
    }
  };
}

export function createScopedTokenPreflightRoute(rateLimiter: RequestHandler): RouteEntry {
  return ['post', '/api/admin/github/scoped-token-preflight', requireManageRuntime, rateLimiter, createScopedTokenPreflightHandler()];
}
