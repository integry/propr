import { antigravityModelIdsMatch, antigravityReportedIdentity } from '../antigravityModelIds.js';
import { normalizeAntigravityModelId } from './antigravityOutputParser.js';

/** The model a run used, and why it fails when the reported identity does not match the requested model. */
export function resolveAntigravityModelIdentity(reportedModel: string | undefined, requestedModel: string | undefined, requireReportedModel: boolean, requestedCliModel?: string): { modelUsed: string; error?: string } {
    const requested = requestedModel ? normalizeAntigravityModelId(requestedModel) : undefined;
    const reported = reportedModel ? normalizeAntigravityModelId(reportedModel) : undefined;
    if (requireReportedModel && requested && !reported) return { modelUsed: 'unknown', error: `Antigravity stream did not report a model identity for requested model "${requested}"` };
    if (reportedModel && requested && !antigravityModelIdsMatch(requestedCliModel ?? requested, reportedModel)) {
        return { modelUsed: reported!, error: `Antigravity reported model "${reported}" but "${requested}" was requested${requestedCliModel ? ` (requested CLI model "${requestedCliModel}", reported "${reportedModel}")` : ''}` };
    }
    return { modelUsed: requested ?? reported ?? 'unknown' };
}

/** Why the stream and the transcript of one run disagree on its conversation or model, if they do. */
export function resolveAntigravityEvidenceConflict(stdoutModel: string | undefined, transcriptModel: string | undefined, stdoutConversation: string | undefined, transcriptConversation: string | undefined): string | undefined {
    if (stdoutConversation && transcriptConversation && stdoutConversation !== transcriptConversation) return `Conflicting Antigravity conversation identities: stdout reported "${stdoutConversation}" but transcript reported "${transcriptConversation}"`;
    if (stdoutModel && transcriptModel) {
        const stdout = antigravityReportedIdentity(stdoutModel);
        const transcript = antigravityReportedIdentity(transcriptModel);
        if (stdout.model !== transcript.model || (stdout.effort && transcript.effort && stdout.effort !== transcript.effort)) return `Conflicting Antigravity model identities: stdout reported "${stdoutModel}" but transcript reported "${transcriptModel}"`;
    }
    return undefined;
}
