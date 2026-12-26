import type { Response } from 'express';
import { createHash } from 'node:crypto';
import { ConfigRouteError } from './configHelpers.js';

/** Hash the complete snapshot, including fields not exposed by MCP. */
export function configRevision(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Only successful repository config reads and writes expose this one header.
// The ordinary CORS middleware still decides which origins may read a response.
export function setRepoConfigRevision(res: Response, snapshot: unknown): void {
  const name = 'X-ProPR-Config-Revision';
  res.setHeader(name, configRevision(snapshot));
  res.setHeader('Access-Control-Expose-Headers', name);
}

/** Must be called while holding the same lock as persistence. */
export function assertConfigRevision(expected: unknown, current: unknown): void {
  if (expected !== undefined && expected !== configRevision(current)) {
    throw new ConfigRouteError(409, { error: 'Configuration changed. Read it again and retry with a new operation key.', code: 'STALE_REVISION' });
  }
}
