import type { Definition, Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { toString } from 'mdast-util-to-string';

/** The repository mount shared by Docker, Sprites and Fly Machines coding runs. */
export const AGENT_WORKSPACE_PATH = '/home/node/workspace';

export interface WorkspaceLinkContext {
    repoOwner?: string;
    repoName?: string;
    headSha?: string;
    workspacePath?: string;
}

export const REPOSITORY_RELATIVE_SUMMARY_PATHS =
    'In your summary, cite files using repository-relative paths in inline code, for example `src/file.ts:42`.';

function encodePathSegment(segment: string): string {
    return encodeURIComponent(segment).replace(/[()]/g, character => character === '(' ? '%28' : '%29');
}

function codeSpan(label: string): string {
    const text = label.replace(/\s+/g, ' ').trim();
    const fence = '`'.repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length)));
    const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
    return `${fence}${pad}${text}${pad}${fence}`;
}

function normalizeAbsolutePath(path: string): string {
    const segments: string[] = [];
    for (const segment of path.split('/')) {
        if (segment === '..') segments.pop();
        else if (segment && segment !== '.') segments.push(segment);
    }
    return `/${segments.join('/')}`;
}

function localTarget(destination: string): { path: string; fragment: string } | undefined {
    const local = destination.replace(/^file:\/\/(?=\/)/i, '');
    if (!/^(?:\/|%2f)/i.test(local) || local.startsWith('//')) return undefined;
    const fragmentStart = local.indexOf('#');
    const explicitFragment = fragmentStart === -1 ? '' : local.slice(fragmentStart);
    const lineSuffix = explicitFragment ? null : /:(\d+)(?:-(\d+))?$/.exec(local);
    const encodedPath = local.slice(0, explicitFragment ? fragmentStart : lineSuffix?.index);
    // Decode once before checking containment and re-encoding each URL segment.
    const decodedPath = encodedPath.replace(/(?:%[0-9a-f]{2})+/gi, escapes => {
        try {
            return decodeURIComponent(escapes);
        } catch {
            return escapes;
        }
    });
    if (!decodedPath.startsWith('/') || decodedPath.startsWith('//')) return undefined;
    const fragment = lineSuffix
        ? `#L${lineSuffix[1]}${lineSuffix[2] ? `-L${lineSuffix[2]}` : ''}`
        : explicitFragment;
    return { path: normalizeAbsolutePath(decodedPath), fragment };
}

interface Replacement {
    start: number;
    end: number;
    text: string;
}

/**
 * Rewrite file citations while keeping surrounding source Markdown intact.
 * A renderer can supply an escaping function if the surrounding prose must
 * render as plain text, as in acceptance-criteria evidence.
 */
export function rewriteWorkspaceLinks(
    markdown: string,
    context: WorkspaceLinkContext = {},
    formatText: (text: string) => string = text => text,
): string {
    if (!/\]\s*(?:\(|:)\s*<?(?:file:\/\/)?(?:\/(?!\/)|%2f)/i.test(markdown)) return formatText(markdown);
    const { workspacePath, repoOwner, repoName, headSha } = context;
    const roots = [workspacePath, AGENT_WORKSPACE_PATH]
        .filter((root): root is string => !!root && root.startsWith('/'))
        .map(normalizeAbsolutePath)
        .filter(root => root !== '/')
        .map(root => root + '/')
        .sort((a, b) => b.length - a.length);
    const blobBase = repoOwner && repoName && headSha
        ? `https://github.com/${encodePathSegment(repoOwner)}/${encodePathSegment(repoName)}/blob/${encodePathSegment(headSha)}`
        : undefined;

    function replaceLink(destination: string, label: string, plainLabel: string, title?: string | null): string | undefined {
        const target = localTarget(destination);
        if (!target) return undefined;
        const root = roots.find(root => target.path.startsWith(root) && target.path.length > root.length);
        if (!root || !blobBase) return codeSpan(plainLabel.trim() || destination);
        const path = target.path.slice(root.length).split('/').map(encodePathSegment).join('/');
        const fragment = target.fragment.replace(/[&\s()\\<>]/g, character => character === '&' ? '&amp;' : encodePathSegment(character));
        const linkTitle = title ? ` "${title.replace(/[\\"]/g, '\\$&')}"` : '';
        return `[${formatText(label)}](${blobBase}/${path}${fragment}${linkTitle})`;
    }

    // Only inspect Markdown nodes. A link-shaped example in code or an image
    // destination is not an agent citation. Offsets preserve unrelated syntax.
    const nodes: Nodes[] = [fromMarkdown(markdown)];
    const definitions = new Map<string, Definition>();
    for (const node of nodes) {
        if ('children' in node && node.type !== 'link' && node.type !== 'linkReference') {
            for (const child of node.children) nodes.push(child);
        }
        if (node.type === 'definition') {
            const previous = definitions.get(node.identifier);
            if (!previous || (node.position?.start.offset ?? 0) < (previous.position?.start.offset ?? 0)) {
                definitions.set(node.identifier, node);
            }
        }
    }

    const replacements: Replacement[] = [];
    for (const node of nodes) {
        const definition = node.type === 'linkReference' ? definitions.get(node.identifier) : undefined;
        const destination = node.type === 'link' ? node : definition;
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (destination && (node.type === 'link' || node.type === 'linkReference') &&
            start !== undefined && end !== undefined && markdown[start] === '[') {
            const labelEnd = markdown.indexOf(']', node.children.at(-1)?.position?.end.offset ?? start + 1);
            const label = markdown.slice(start + 1, labelEnd);
            const text = replaceLink(destination.url, label, toString(node), destination.title);
            if (text !== undefined) replacements.push({ start, end, text });
            continue;
        }
        // Some agents omit angle brackets around paths containing spaces.
        if (node.type === 'text' && start !== undefined && end !== undefined) {
            const source = markdown.slice(start, end);
            for (const match of source.matchAll(/(?<![!\\])\[([^\[\]\n]+)\]\(((?:file:\/\/)?\/(?:[^()\r\n]|\([^()\r\n]*\))+)\)/gi)) {
                if (!/[ \t]/.test(match[2])) continue;
                const text = replaceLink(match[2], match[1], match[1]);
                if (text !== undefined) {
                    const offset = start + match.index;
                    replacements.push({ start: offset, end: offset + match[0].length, text });
                }
            }
        }
    }

    let result = '';
    let cursor = 0;
    for (const { start, end, text } of replacements.sort((a, b) => a.start - b.start)) {
        result += formatText(markdown.slice(cursor, start)) + text;
        cursor = end;
    }
    return result + formatText(markdown.slice(cursor));
}
