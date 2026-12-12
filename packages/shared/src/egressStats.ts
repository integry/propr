/**
 * Egress proxy statistics shared with the runner protocol. Kept free of Node
 * imports so the public `@propr/shared` entrypoint type-checks without
 * `@types/node`.
 */

/** Distinct denied hosts kept by name; the rest are still counted. */
export const EGRESS_DENIED_HOST_LIMIT = 100;

export interface EgressDeniedHost { host: string; count: number }
export interface EgressProxyStats {
    allowedConnections: number;
    deniedConnections: number;
    deniedHosts: EgressDeniedHost[];
    /** Distinct denied hosts beyond {@link EGRESS_DENIED_HOST_LIMIT}, and their attempts. */
    omittedDeniedHosts: number;
    omittedDeniedAttempts: number;
    /** Allowed connections the upstream (or the worker's proxy) refused or never answered. */
    failedConnections: number;
    failedHosts: EgressDeniedHost[];
}
