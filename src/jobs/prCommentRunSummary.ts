import { sanitizeAgentReport, type ClaudeCodeResponse } from '@propr/core';

/** Empty when no summary was chosen: the commit subject then falls back to the request title. */
export function agentChangesSummary(claudeResult: ClaudeCodeResponse): string {
    return claudeResult.summarySelection === 'none' ? '' : sanitizeAgentReport(claudeResult.summary || claudeResult.finalResult?.result || '');
}
