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

/** What the waiting branch of the implement route did: `sent` the waiting answer, or admitted the start (`release` gives it up). */
export interface StartAdmission { sent: boolean; release: () => Promise<void> }

/** No admission: the route's internal (MCP) use, which its caller admitted. */
export const NO_START_ADMISSION: StartAdmission = { sent: false, release: async () => {} };

/**
 * The waiting branch of the per-issue implement route: while a prerequisite plan has not landed nothing starts; the
 * request is stored, answered with `202 waiting`, and replayed through the same route when the last one lands.
 * `sent` is true when the response was sent; otherwise the start was admitted, and `release` must be called when
 * the start is then refused, so the plan's prerequisites can change again.
 */
export async function sendWaitingImplementStart(req: FlatRequest, res: Response, draftId: string, issueNumber: number): Promise<StartAdmission> {
  const gate = await gateWaitingPlanStart(draftId, { source: 'rest', args: { ...(req.body ?? {}), route: 'implement', issueNumber },
    requestedBy: restStartRequester(req) });
  if (!gate.waiting) return { sent: false, release: gate.release ?? NO_START_ADMISSION.release };
  res.status(202).json({ status: 'waiting', waiting: true, waitingFor: gate.waitingFor, replaced: gate.replaced, requestedAt: gate.requestedAt });
  return { sent: true, release: NO_START_ADMISSION.release };
}
