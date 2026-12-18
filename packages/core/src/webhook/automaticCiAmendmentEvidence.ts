import type { AutomaticCiEvidenceClient, AutomaticCiReport, CurrentAutomaticCiReport } from './automaticCiFollowupEvidence.js';

const MAX_EDITS = 32;
const EDIT_PROOF = `query AutomaticCiGroupedEdit($id: ID!, $count: Int!) {
  node(id: $id) {
    ... on IssueComment {
      id fullDatabaseId body lastEditedAt
      author { __typename login ... on Bot { id } }
      editor { __typename login ... on Bot { id } }
      userContentEdits(first: $count) {
        totalCount pageInfo { hasNextPage }
        nodes { editedAt deletedAt editor { __typename login ... on Bot { id } } }
      }
    }
  }
}`;

type AmendProof = 'current' | 'stale' | 'unverified';

function object(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function time(value: unknown): number {
    return typeof value === 'string' ? Date.parse(value) : NaN;
}

function sameApp(value: unknown, report: CurrentAutomaticCiReport): boolean {
    const actor = object(value);
    return actor?.__typename === 'Bot' && actor.id === report.authorNodeId
        && (actor.login === report.author || actor.login === report.author.replace(/\[bot\]$/, ''));
}

function canonicalSuperset(previous: AutomaticCiReport, live: CurrentAutomaticCiReport): boolean {
    const now = live.evidence;
    if (previous.origin !== 'propr-app' || now.origin !== 'propr-app' || now.headSha !== previous.headSha
        || now.authorId !== previous.authorId || now.updatedAt <= previous.updatedAt
        || !previous.receiptKeys?.length || !now.receiptKeys) return false;
    const receipts = new Set(now.receiptKeys);
    return receipts.size > previous.receiptKeys.length && previous.receiptKeys.every(key => receipts.has(key));
}

/** The REST author does not prove who edited a bot comment. Bind the latest
 * body and require complete provider-recorded same-Bot edit provenance since
 * the accepted revision, including intermediary edits the producer may preserve.
 */
export async function proveProprCiAmendment(
    previous: AutomaticCiReport, live: CurrentAutomaticCiReport, github: AutomaticCiEvidenceClient,
): Promise<AmendProof> {
    if (!canonicalSuperset(previous, live)) return 'stale';
    if (!github.graphql || !live.nodeId || !live.authorNodeId) return 'unverified';
    try {
        const response = object(await github.graphql(EDIT_PROOF, { id: live.nodeId, count: MAX_EDITS }));
        const node = object(response?.node);
        if (!node || node.id !== live.nodeId || String(node.fullDatabaseId) !== String(live.evidence.commentId)
            || node.body !== live.body || time(node.lastEditedAt) !== live.evidence.updatedAt
            || !sameApp(node.author, live)) return 'unverified';
        return checkEditHistory(node, previous, live);
    } catch {
        return 'unverified';
    }
}

function checkEditHistory(node: Record<string, unknown>, previous: AutomaticCiReport, live: CurrentAutomaticCiReport): AmendProof {
    if (!node.editor) return 'unverified';
    if (!sameApp(node.editor, live)) return 'stale';
    const history = object(node.userContentEdits);
    if (!Array.isArray(history?.nodes) || history.totalCount !== history.nodes.length
        || history.nodes.length > MAX_EDITS || object(history.pageInfo)?.hasNextPage !== false) return 'unverified';
    let latest = false;
    for (const rawEdit of history.nodes) {
        const edit = object(rawEdit);
        const editedAt = time(edit?.editedAt);
        if (!edit || !Number.isFinite(editedAt) || editedAt > live.evidence.updatedAt) return 'unverified';
        if (editedAt < previous.updatedAt) continue;
        if (edit.deletedAt !== null || !edit.editor) return 'unverified';
        if (!sameApp(edit.editor, live)) return 'stale';
        latest ||= editedAt === live.evidence.updatedAt;
    }
    return latest ? 'current' : 'unverified';
}
