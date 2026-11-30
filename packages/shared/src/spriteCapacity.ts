export const DEFAULT_SPRITE_TASK_POOL_SIZE = 2;
export const DEFAULT_SPRITE_TOKEN_CAP = 3;

/** The dashboard override survives worker restarts and inventory reconciliation. */
export const spriteTaskPoolSizeKey = (inventoryKey: string) => inventoryKey + ':task-pool-size';

export function spriteCapacityConfig(env: Record<string, string | undefined>) {
    const poolSize = Number(env.PROPR_SPRITES_MAX ?? DEFAULT_SPRITE_TASK_POOL_SIZE);
    // Preserve the previous total ceiling of installations configured above the Free Plan limit.
    const tokenCap = Number(env.PROPR_SPRITES_TOKEN_MAX ?? Math.max(DEFAULT_SPRITE_TOKEN_CAP, poolSize));
    if (!Number.isSafeInteger(poolSize) || poolSize < 1) throw new Error('Invalid PROPR_SPRITES_MAX');
    if (!Number.isSafeInteger(tokenCap) || tokenCap < 2) throw new Error('PROPR_SPRITES_TOKEN_MAX must allow at least one task Sprite and one login Sprite');
    return { poolSize: Math.min(poolSize, tokenCap - 1), tokenCap };
}
