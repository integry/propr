/** Tenant-facing, read-only view. No ledger receipts, payment IDs, tenant IDs,
 * run IDs or authentication data may cross into the display model. */
export interface HostedLiteCreditView {
    remainingSeconds: number;
    expiresAt: number;
    spendable: boolean;
}
export type HostedLiteBalanceView =
    | { state: 'unavailable' }
    | {
        state: 'available';
        readAt: number;
        spendableSeconds: number;
        allowance: (HostedLiteCreditView & { kind: 'monthly' | 'trial' }) | null;
        packs: HostedLiteCreditView[];
    };
