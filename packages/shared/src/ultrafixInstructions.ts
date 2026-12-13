// Shared by the two command producers, webhook intake and workers replaying older jobs.
// These exact standalone captions explain the trigger, not work for the fixer.
// Never infer that from the author: MCP posts real requests as the same bot.
export const DEFAULT_SYSTEM_ULTRAFIX_REASON = 'Triggered automatically by the requested execution settings.';
export const EPIC_PR_ULTRAFIX_REASON = "Triggered automatically by the plan's finalization policy.";

export function ultrafixInstructionSource(raw = ''): string {
    const text = raw.trim();
    return text === DEFAULT_SYSTEM_ULTRAFIX_REASON || text === EPIC_PR_ULTRAFIX_REASON ? '' : raw;
}

/** Hidden transport metadata (MCP receipts, goal proofs and epic markers) is not a request.
 * Keep the original in loop metadata: admission revalidates the signed proof on every step. */
export function ultrafixInstructionText(raw?: string): string {
    return ultrafixInstructionSource((raw ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').trim());
}

/** One status per top-level list entry, in source order. Unlisted prose is one request. */
export function ultrafixInstructionCount(text: string): number {
    if (!text) return 0;
    const entries = [...text.matchAll(/^([ \t]*)(?:\d+[.)]|[-+*])[ \t]+\S/gm)];
    if (!entries.length) return 1;
    const indent = Math.min(...entries.map(entry => entry[1].length));
    return entries.filter(entry => entry[1].length === indent).length;
}
