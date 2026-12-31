import { getModelName } from '@propr/core';
import { humanizeModelId, MODEL_INFO_MAP } from '@propr/shared';
import type { ReviewAssignment } from './prReviewRunner.js';

/** Display the resolved/reported model, not the routing label. Pool identity
 * remains visible, while the actual model and route IDs stay in receipts. */
export function reviewModelDisplayName(assignment: ReviewAssignment, reportedModel?: string): string {
    const resolved = assignment.physicalModel || assignment.model;
    const info = Object.hasOwn(MODEL_INFO_MAP, resolved) ? MODEL_INFO_MAP[resolved] : undefined;
    // A provider can report the same model using its short alias, provider
    // ID or qualified name. Use the already resolved physical identity
    // rather than re-resolving a historical model to a newer release.
    const aliases = [`${assignment.agentAlias}:${resolved}`, assignment.physicalAgentAlias ? `${assignment.physicalAgentAlias}:${resolved}` : undefined, info?.shortAlias, info?.openRouterId];
    const display = getModelName(!reportedModel || aliases.includes(reportedModel) ? resolved : reportedModel);
    const poolName = assignment.synthetic ? humanizeModelId(assignment.agentAlias) : '';
    const pool = assignment.synthetic ? ` (via ${poolName}${/\bpool$/iu.test(poolName) ? '' : ' pool'})` : '';
    // These are host/config-derived labels, not heading or link Markdown.
    return `${display}${pool}`.replace(/\s+/gu, ' ').trim().replace(/[\\`*_[\]<>#]/gu, '\\$&');
}
