const KEY = 'sprite_version';
export type SpriteVersion = 1 | 2;

export function parseSpriteVersion(setting: unknown): SpriteVersion {
    if (setting && typeof setting === 'object' && 'version' in setting && Object.keys(setting).length === 1
        && (setting.version === 1 || setting.version === 2)) return setting.version;
    throw new Error('Sprites version must be 1 or 2');
}

/** Bypass the process-local config cache for both worker admissions and API logins. */
export async function loadSpriteVersion(): Promise<SpriteVersion> {
    const { getConfigStrict } = await import('../../../config/configStore.js');
    return parseSpriteVersion(await getConfigStrict<unknown>(KEY, { version: 1 }));
}

export async function saveSpriteVersion(version: SpriteVersion): Promise<boolean> {
    const { saveConfig } = await import('../../../config/configStore.js');
    return saveConfig(KEY, { version: parseSpriteVersion({ version }) });
}
