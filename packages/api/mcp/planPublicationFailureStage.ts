import type { McpErrorStage } from './errorEnvelope.js';

export type PublicationStep = 'authorize' | 'create_issue' | 'load_issues' | 'record_issue' | 'verify_claim' | 'complete';

export function failureStage(step: PublicationStep, stage: McpErrorStage | null): McpErrorStage {
  if (step === 'authorize') return 'authorization';
  if (['load_issues', 'record_issue', 'verify_claim', 'complete'].includes(step)) return 'database';
  if (step === 'create_issue') return 'github';
  if (stage) return stage;
  return 'github';
}
