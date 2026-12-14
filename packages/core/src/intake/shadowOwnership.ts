import type { SharedOccurrenceReceipt } from './sharedOccurrenceJournal.js';

interface Identity {
    instance: string;
    incarnation: string;
}

interface Capability {
    agent: string;
    model: string;
}

interface Peer extends Identity {
    authorized: boolean;
    ready: boolean;
    capabilities: readonly Capability[];
}

/** Synthetic facts for one occurrence, not assertions accepted from a peer. */
export interface ShadowSnapshot {
    /** First unsettled receipt in this lane, not the most recently observed one. */
    head: SharedOccurrenceReceipt | null;
    state: 'idle' | 'busy' | 'expired' | 'draining' | 'unknown';
    writesReconciled: boolean;
    /** null means known unbound, never "we couldn't find the owner". */
    owner: Identity | null;
    pin: string | null;
    required: readonly Capability[];
    peers: readonly Peer[];
}

type Comparison =
    | { outcome: 'candidate'; instance: string; incarnation: string }
    | { outcome: 'hold'; reason: 'unavailable' | 'not-head' | 'unsafe-lane' | 'ambiguous'
        | 'handoff-required' | 'no-candidate' };

function resolved(value: string): boolean {
    return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function validReceipt(receipt: SharedOccurrenceReceipt): boolean {
    return resolved(receipt?.lane) && resolved(receipt.occurrence)
        && Number.isSafeInteger(receipt.sequence) && receipt.sequence > 0;
}

function validCapabilities(pairs: readonly Capability[]): boolean {
    if (!Array.isArray(pairs)) return false;
    // every/some skip holes, which could silently relax a matrix requirement.
    for (const pair of pairs) {
        if (!resolved(pair?.agent) || !resolved(pair.model)) return false;
    }
    return true;
}

function validPeer(peer: Peer): boolean {
    return resolved(peer?.instance) && resolved(peer.incarnation)
        && typeof peer.authorized === 'boolean' && typeof peer.ready === 'boolean'
        && validCapabilities(peer.capabilities);
}

function validPolicy({ owner, pin, required }: ShadowSnapshot): boolean {
    return (pin === null || resolved(pin))
        && (owner === null || (resolved(owner?.instance) && resolved(owner?.incarnation)))
        && validCapabilities(required) && required.length > 0;
}

function eligible(peer: Peer, { owner, pin, required }: ShadowSnapshot): boolean {
    if (owner && (owner.instance !== peer.instance || owner.incarnation !== peer.incarnation)) return false;
    if (pin !== null && pin !== peer.instance) return false;
    return peer.authorized === true && peer.ready === true
        && required.every(pair => peer.capabilities.some(c => c.agent === pair.agent && c.model === pair.model));
}

/**
 * Compare a journal observation against one synthetic coordinator snapshot.
 * Neither a candidate nor a hold changes intake. This never grants a lease,
 * infers settlement from a replay, or treats owner expiry as a safe handoff.
 */
export function compareShadowOwnership(
    receipt: SharedOccurrenceReceipt, snapshot: ShadowSnapshot | null,
): Comparison {
    if (!snapshot) return { outcome: 'hold', reason: 'unavailable' };
    const { head, owner, peers } = snapshot;
    if (!validReceipt(receipt) || !Array.isArray(peers)) return { outcome: 'hold', reason: 'ambiguous' };
    if (!head || head.lane !== receipt.lane || head.sequence !== receipt.sequence || head.occurrence !== receipt.occurrence) {
        return { outcome: 'hold', reason: 'not-head' };
    }
    if (snapshot.state !== 'idle' || snapshot.writesReconciled !== true) {
        return { outcome: 'hold', reason: 'unsafe-lane' };
    }
    if (!validPolicy(snapshot)) {
        return { outcome: 'hold', reason: 'ambiguous' };
    }

    const seen = new Set<string>();
    let candidate: Peer | undefined;
    for (const peer of peers) {
        // Never break a tie between two reports for the same installation,
        // even if only one incarnation appears ready.
        if (!validPeer(peer) || seen.has(peer.instance)) {
            return { outcome: 'hold', reason: 'ambiguous' };
        }
        seen.add(peer.instance);
        if (!eligible(peer, snapshot)) continue;
        // Stable across observer order and host locale, not a scheduling policy.
        if (!candidate || peer.instance < candidate.instance) candidate = peer;
    }
    if (!candidate) return { outcome: 'hold', reason: owner ? 'handoff-required' : 'no-candidate' };
    return { outcome: 'candidate', instance: candidate.instance, incarnation: candidate.incarnation };
}
