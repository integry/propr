import type { getAuthenticatedOctokit } from '@propr/core';

type Request = Awaited<ReturnType<typeof getAuthenticatedOctokit>>['request'];
type CommentRoute =
    | 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments'
    | 'GET /repos/{owner}/{repo}/pulls/{pull_number}/comments';
type CommentOptions = { owner: string; repo: string; per_page: number } &
    ({ issue_number: number; pull_number?: never } | { pull_number: number; issue_number?: never });
type CommentClient = {
    request?: Request;
    paginate: <T>(endpoint: string, options: Record<string, unknown>) => Promise<T[]>;
};

type Page = {
    etag: string;
    rows: unknown[];
    hasNext: boolean;
    bytes: number;
};

const MAX_PAGES = 1024;
const MAX_BYTES = 8 * 1024 * 1024;

/** The authenticated Octokit instance is fixed to an installation and API host. */
const caches = new WeakMap<CommentClient, PageCache>();

class PageCache {
    private readonly pages = new Map<string, Page>();
    private bytes = 0;

    get(key: string) {
        const page = this.pages.get(key);
        if (page) {
            this.pages.delete(key);
            this.pages.set(key, page);
        }
        return page;
    }

    delete(key: string) {
        const page = this.pages.get(key);
        if (page) this.bytes -= page.bytes;
        this.pages.delete(key);
    }

    set(key: string, page: Page) {
        this.delete(key);
        if (page.bytes > MAX_BYTES) return;
        this.pages.set(key, page);
        this.bytes += page.bytes;
        while (this.pages.size > MAX_PAGES || this.bytes > MAX_BYTES) {
            const oldest = this.pages.keys().next().value;
            if (oldest === undefined) break;
            this.delete(oldest);
        }
    }
}

function isNotModified(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'status' in error && error.status === 304;
}

/**
 * Revalidate each page independently. A matching first page says nothing about
 * edits/deletions on later pages, and its body may be unchanged when a new page
 * is added. Never use cached data on an authorization or network error.
 */
export async function fetchConditionalCommentPages<T>(client: CommentClient, route: CommentRoute, options: CommentOptions): Promise<T[]> {
    if (!client.request) return client.paginate<T>(route, options);

    let cache = caches.get(client);
    if (!cache) {
        cache = new PageCache();
        caches.set(client, cache);
    }
    const result: T[] = [];
    for (let page = 1; ; page++) {
        const key = JSON.stringify([route, options.owner, options.repo, options.issue_number ?? options.pull_number, options.per_page, page]);
        const cached = cache.get(key);
        try {
            const response = await client.request(route, {
                ...options, page,
                ...(cached ? { headers: { 'if-none-match': cached.etag } } : {}),
            });
            const rows = response.data;
            const hasNext = /;\s*rel="next"/.test(response.headers.link ?? '');
            const etag = response.headers.etag;
            if (etag) {
                cache.set(key, { etag, rows, hasNext, bytes: Buffer.byteLength(JSON.stringify(rows)) });
            } else {
                cache.delete(key);
            }
            result.push(...rows as T[]);
            if (!hasNext) return result;
        } catch (error) {
            // Octokit's request client exposes 304 as a RequestError.
            if (!cached || !isNotModified(error)) throw error;
            result.push(...cached.rows as T[]);
            // A full last page can acquire a next page without changing its
            // ETag or returning a Link on the 304. Probe the following page.
            if (!cached.hasNext && cached.rows.length < options.per_page) return result;
        }
    }
}
