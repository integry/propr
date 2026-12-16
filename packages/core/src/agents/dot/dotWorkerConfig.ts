export interface DotWorkerConfig {
    readonly id: string;
    readonly tokenSha256: string;
    readonly repositories: readonly string[];
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function readDotWorkerConfig(raw = process.env.PROPR_DOT_WORKERS): readonly DotWorkerConfig[] {
    if (!raw || Buffer.byteLength(raw, 'utf8') > 96 * 1024) return [];
    try {
        const input: unknown = JSON.parse(raw);
        if (!Array.isArray(input) || input.length === 0 || input.length > 32) return [];
        const ids = new Set<string>();
        const hashes = new Set<string>();
        const entries: DotWorkerConfig[] = [];
        for (const value of input as unknown[]) {
            if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return [];
            const { id, tokenSha256, repositories } = value as Partial<DotWorkerConfig>;
            if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || ids.has(id)) return [];
            if (typeof tokenSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(tokenSha256) || hashes.has(tokenSha256)) return [];
            if (!Array.isArray(repositories) || repositories.length === 0 || repositories.length > 100) return [];
            const normalized: string[] = [];
            for (const repository of repositories as unknown[]) {
                if (typeof repository !== 'string' || repository.length > 255 || !REPO.test(repository) ||
                    repository.split('/').some(part => part === '.' || part === '..')) return [];
                normalized.push(repository.toLowerCase());
            }
            if (new Set(normalized).size !== normalized.length) return [];
            ids.add(id);
            hashes.add(tokenSha256);
            entries.push({ id, tokenSha256, repositories: normalized });
        }
        return entries;
    } catch {
        return [];
    }
}
