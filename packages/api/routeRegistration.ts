import type { Express, RequestHandler } from 'express';
import { timeApiRouteHandler } from './apiPerformanceTiming.js';
import type { RouteEntry } from './routeRegistry.js';

export function assertNoDuplicateRoutes(routes: RouteEntry[]): void {
  const seen = new Set<string>();
  routes.forEach(([method, path]) => {
    const key = `${method} ${path}`;
    if (seen.has(key)) throw new Error(`Duplicate route registration detected for ${key}`);
    seen.add(key);
  });
}

export function registerRouteEntries(app: Express, routes: RouteEntry[]): void {
  routes.forEach(([method, path, ...handlers]) => {
    const finalHandler = handlers.at(-1);
    if (!finalHandler) return;
    app[method](
      path,
      ...handlers.slice(0, -1),
      timeApiRouteHandler(method, path, finalHandler as RequestHandler) as RequestHandler<never>,
    );
  });
}
