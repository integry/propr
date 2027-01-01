type Store = {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<unknown>;
    del(key: string): Promise<unknown>;
};
type Client = { request(route: string, params: Record<string, unknown>): Promise<unknown> };

type HandoffLabel = { head: string; label: string; completedKey: string };

export function ultrafixLabelOwnershipKey(repository: string, prNumber: number) {
    return `propr:ultrafix-label:${repository.toLowerCase()}:${prNumber}`;
}

/** Called under the native UltraFix label transition lock. */
export async function updateUltrafixHandoffLabel(redis: Store, getClient: () => Promise<Client>,
    repository: string, prNumber: number, passed?: HandoffLabel) {
    const key = ultrafixLabelOwnershipKey(repository, prNumber);
    const stored = await redis.get(key);
    if (!passed && !stored) return false;
    const client = await getClient();
    const [owner, repo] = repository.split('/');
    const params = { owner, repo, issue_number: prNumber };
    const read = async () => (await client.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner, repo, pull_number: prNumber,
    }) as { data: { state: string; draft?: boolean; head: { sha: string }; labels?: { name: string }[] } }).data;
    let pr = await read();
    const owned = stored ? JSON.parse(stored) as HandoffLabel : null;
    if (owned && owned.head !== pr.head.sha) {
        try {
            await client.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { ...params, name: owned.label });
        } catch (error) {
            if ((error as { status?: number }).status !== 404) throw error;
        }
        await redis.del(owned.completedKey);
        await redis.del(key);
    }
    if (!passed || pr.head.sha !== passed.head || pr.state !== 'open' || pr.draft !== false) return false;
    try {
        await client.request('GET /repos/{owner}/{repo}/labels/{name}', { owner, repo, name: passed.label });
    } catch (error) {
        if ((error as { status?: number }).status === 404) return true;
        throw error;
    }
    pr = await read();
    if (pr.state !== 'open' || pr.draft !== false || pr.head.sha !== passed.head) return false;
    if (pr.labels?.some(label => label.name.toLowerCase() === passed.label.toLowerCase())) return true;
    await client.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { ...params, labels: [passed.label] });
    await redis.set(key, JSON.stringify(passed));
    const confirmed = await read();
    if (confirmed.head.sha !== passed.head || confirmed.state !== 'open' || confirmed.draft !== false) {
        await client.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { ...params, name: passed.label });
        await redis.del(key);
        return false;
    }
    return true;
}
