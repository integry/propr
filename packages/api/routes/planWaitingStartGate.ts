import type { Response } from 'express';
import { gateWaitingPlanStart, type PlanStartRequest } from '@propr/core';
import type { FlatRequest } from '../requestTypes.js';

/**
 * Who asked for a REST start, as it is stored with a waiting start: their membership source is kept so the
 * automatic start can tell a membership revoked meanwhile (see `authorizeStoredRestStart`).
 */
export function restStartRequester(req: FlatRequest): PlanStartRequest['requestedBy'] {
  return { userId: req.user!.id, login: req.user!.login || req.user!.username || null, membershipSource: req.authorization?.source ?? null };
}

/**
 * The waiting branch of the per-issue implement route: while a prerequisite plan has not landed nothing starts; the
 * request is stored, answered with `202 waiting`, and replayed through the same route when the last one lands.
 * Returns true when the response was sent.
 */
export async function sendWaitingImplementStart(req: FlatRequest, res: Response, draftId: string, issueNumber: number): Promise<boolean> {
  const gate = await gateWaitingPlanStart(draftId, { source: 'rest', args: { ...(req.body ?? {}), route: 'implement', issueNumber },
    requestedBy: restStartRequester(req) });
  if (!gate.waiting) return false;
  res.status(202).json({ status: 'waiting', waiting: true, waitingFor: gate.waitingFor, replaced: gate.replaced, requestedAt: gate.requestedAt });
  return true;
}
