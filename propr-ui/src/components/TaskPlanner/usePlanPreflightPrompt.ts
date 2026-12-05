import { useCallback, useState } from 'react';
import { PlanPreflightRefusedError, type PlanPreflightFindings } from '../../api/planIssuesApi';

/** A start the preflight refused, with the same start acknowledging its errors. */
export interface PlanPreflightPrompt {
  preflight: PlanPreflightFindings;
  startAnyway: () => Promise<void>;
}

/**
 * Holds the preflight findings of a refused epic or auto-merge start until the user
 * cancels, or starts anyway (the same request again with `acknowledgePreflight: true`).
 */
export function usePlanPreflightPrompt() {
  const [prompt, setPrompt] = useState<PlanPreflightPrompt | null>(null);
  /** Opens the prompt when `error` is a preflight refusal; returns whether it was one. */
  const offer = useCallback((error: unknown, startAnyway: () => Promise<void>): boolean => {
    if (!(error instanceof PlanPreflightRefusedError)) return false;
    setPrompt({ preflight: error.preflight, startAnyway });
    return true;
  }, []);
  const dismiss = useCallback(() => setPrompt(null), []);
  const confirm = useCallback(async () => {
    const current = prompt;
    setPrompt(null);
    await current?.startAnyway();
  }, [prompt]);
  return { prompt, offer, dismiss, confirm };
}
