import type { Response } from 'express';
import { EpicQueueRequestError } from './planIssueEpicQueue.js';
import { evaluatePlanPreflight, recordPlanPreflightAcknowledged, type PlanPreflightFinding, type PlanPreflightMode, type PlanPreflightReport } from '@propr/core';

/** What a start that passed (or acknowledged) its preflight returns beside its result. */
export interface PlanPreflightOutcome {
  errors: PlanPreflightFinding[];
  warnings: PlanPreflightFinding[];
  /** True when errors were found and the caller started anyway with `acknowledgePreflight: true`. */
  acknowledged: boolean;
}

/** An unattended start refused by its preflight: nothing was dispatched and no queue was created. */
export class PlanPreflightRefusedError extends Error {
  readonly status = 409;
  readonly code = 'PREFLIGHT_FAILED';
  constructor(readonly report: PlanPreflightReport) {
    const codes = [...new Set(report.errors.map(entry => entry.code))].join(', ');
    super(`The plan start preflight found ${report.errors.length} error${report.errors.length === 1 ? '' : 's'} (${codes}); nothing was started. `
      + 'Fix them, or start anyway with acknowledgePreflight: true.');
    this.name = 'PlanPreflightRefusedError';
  }

  /** The structured body: every error and warning with its code, issue number and message. */
  get preflight(): { errors: PlanPreflightFinding[]; warnings: PlanPreflightFinding[] } {
    return { errors: this.report.errors, warnings: this.report.warnings };
  }
}

export interface PlanPreflightGate {
  outcome: PlanPreflightOutcome;
  /** Journals the acknowledgement once the start went ahead; a no-op when nothing was acknowledged. */
  recordAcknowledgement: (who: string) => Promise<void>;
}

/**
 * Runs the preflight of an unattended start before anything is dispatched or queued.
 * Throws PlanPreflightRefusedError when it finds errors the caller did not acknowledge.
 */
export async function gatePlanStart(params: {
  draftId: string; repository: string; selected: readonly number[]; mode: PlanPreflightMode; acknowledge: boolean; source: 'mcp' | 'rest';
  /** A cycle the start's read-back of the GitHub "blocked by" links found; reported as a DEPENDENCY_CYCLE error. */
  dependencyCycle?: readonly number[] | null;
}): Promise<PlanPreflightGate> {
  const report = await evaluatePlanPreflight(params.draftId, { selected: params.selected, mode: params.mode, dependencyCycle: params.dependencyCycle });
  if (!report) return { outcome: { errors: [], warnings: [], acknowledged: false }, recordAcknowledgement: async () => undefined };
  if (!report.ok && !params.acknowledge) throw new PlanPreflightRefusedError(report);
  const acknowledged = !report.ok;
  return {
    outcome: { errors: report.errors, warnings: report.warnings, acknowledged },
    recordAcknowledgement: async (who: string) => {
      if (!acknowledged) return;
      await recordPlanPreflightAcknowledged({ draftId: params.draftId, repository: params.repository, report,
        acknowledgedBy: who, source: params.source, issues: params.selected });
    },
  };
}

/** Reads an optional boolean `acknowledgePreflight` from a REST body; anything else but a boolean is refused. */
export function parseAcknowledgePreflight(body: Record<string, unknown> | undefined): boolean | string {
  const value = body?.acknowledgePreflight;
  if (value === undefined) return false;
  return typeof value === 'boolean' ? value : 'acknowledgePreflight must be a boolean';
}

/** An invalid `acknowledgePreflight` on a REST start. */
export class PlanPreflightRequestError extends EpicQueueRequestError {
  override readonly status = 400;
}

/**
 * The preflight of one REST start: `run` is handed to the enqueue path, which calls it with
 * the issues the start would run; `finish` journals an acknowledgement and adds the outcome
 * to the response. A start that never calls `run` (one issue by hand) gets no preflight.
 */
export function restStartPreflight(params: { draftId: string; repository: string; mode: PlanPreflightMode; body: unknown }) {
  const acknowledge = parseAcknowledgePreflight(params.body as Record<string, unknown> | undefined);
  if (typeof acknowledge === 'string') throw new PlanPreflightRequestError(acknowledge);
  let gate: PlanPreflightGate | null = null;
  return {
    run: async (selected: number[], options: { dependencyCycle?: readonly number[] | null } = {}): Promise<void> => {
      gate = await gatePlanStart({ draftId: params.draftId, repository: params.repository, selected, mode: params.mode, acknowledge, source: 'rest',
        dependencyCycle: options.dependencyCycle });
    },
    finish: async <T>(result: T, who: string): Promise<T | (T & { preflight: PlanPreflightOutcome })> => {
      const passed = gate as PlanPreflightGate | null;
      if (!passed) return result;
      await passed.recordAcknowledgement(who);
      return result && typeof result === 'object' && !Array.isArray(result) ? { ...result, preflight: passed.outcome } : result;
    },
  };
}

/** Answers a start the preflight refused (its status, code and findings); false for any other error. */
export function sendPlanPreflightError(res: Response, error: unknown): boolean {
  if (!(error instanceof PlanPreflightRefusedError)) return false;
  res.status(error.status).json({ error: error.message, code: error.code, preflight: error.preflight });
  return true;
}
