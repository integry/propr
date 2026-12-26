/**
 * Markdown for the review digest section of pull request descriptions and
 * completion comments. Bounded, and every repository- or agent-controlled
 * string is a code span (paths, dependency names, validation commands,
 * acceptance criteria) or, for the agent's evidence, escaped text whose own
 * inline code spans stay code spans and workspace citations can link to the PR head.
 */
import { ACCEPTANCE_CRITERION_STATUS_LABEL, rewriteWorkspaceLinks, type AcceptanceCriterionStatus, type WorkspaceLinkContext } from '@propr/shared';
import { describeRepositoryValidationStatus } from './repositoryValidationResult.js';
import { REVIEW_RISK_TIERS, type ReviewDigest, type ReviewDigestFile, type ReviewRiskReason, type ReviewRiskTier } from './reviewDigest.js';
import { redactSecrets } from '../utils/secretRedaction.js';

/** Files listed across all tiers, like the `files_changed` section. */
export const REVIEW_DIGEST_MAX_LISTED_FILES = 50;
const MAX_LISTED_DEPENDENCIES = 30;
const MAX_LISTED_COMMANDS = 20;
const MAX_COMMAND_LABEL_LENGTH = 120;

const TIER_LABEL: Record<ReviewRiskTier, string> = { high: 'High risk', normal: 'Normal risk', low: 'Low risk' };
const REASON_LABEL: Record<ReviewRiskReason, string> = {
    review_risk_paths: 'matches `review.risk_paths`',
    ci_workflow: 'CI or workflow file',
    propr_configuration: 'ProPR configuration',
    agent_configuration: 'agent configuration',
    lockfile: 'lockfile',
    dependency_manifest: 'dependency manifest',
    database_migration: 'database migration',
    auth_path: 'auth-looking path',
    payment_path: 'payment-looking path',
    documentation: 'documentation',
    test: 'test',
};

/** A CommonMark code span that holds any text: the fence is longer than every backtick run inside. */
function codeSpan(text: string): string {
    // Line breaks would end the list item; other control characters are invisible.
    // eslint-disable-next-line no-control-regex
    const clean = text.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
    const longest = Math.max(0, ...(clean.match(/`+/g) ?? []).map(run => run.length));
    const fence = '`'.repeat(longest + 1);
    const pad = /^[` ]|[` ]$/.test(clean) ? ' ' : '';
    return `${fence}${pad}${clean}${pad}${fence}`;
}

/** Markdown and autolink punctuation, escaped so agent text renders as written: no emphasis, links, HTML, mentions or URLs. */
const INLINE_TEXT_SPECIALS = /[\\`*_{}[\]()<>#!|~@:&]/g;
/**
 * GitHub's extended autolinks also link a bare `www.` address, which holds no
 * special character; escaping the dot after `www` (in any case) splits the
 * prefix, so it renders as written and links nothing.
 */
const WWW_AUTOLINK_PREFIX = /(www)\./gi;

function inlineText(text: string): string {
    return text.replace(INLINE_TEXT_SPECIALS, '\\$&').replace(WWW_AUTOLINK_PREFIX, '$1\\.');
}

/**
 * Agent-written text that may contain inline code, such as "`a.test.ts` covers
 * it": its code spans (a backtick run closed by a run of the same length) stay
 * code spans, the rest is escaped text. Wrapping the whole text in one code
 * span would show the inner backticks literally.
 */
function inlineMarkdown(text: string): string {
    // eslint-disable-next-line no-control-regex
    const clean = text.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
    const parts: string[] = [];
    let textStart = 0;
    let index = 0;
    while (index < clean.length) {
        const open = clean.indexOf('`', index);
        if (open === -1) break;
        let length = 1;
        while (clean[open + length] === '`') length++;
        const close = findClosingRun(clean, open + length, length);
        if (close === -1) {
            index = open + length;
            continue;
        }
        let content = clean.slice(open + length, close);
        // CommonMark strips one space from each side of a span that is not all spaces.
        if (/^ .*[^ ].* $/.test(content)) content = content.slice(1, -1);
        parts.push(inlineText(clean.slice(textStart, open)));
        if (content.trim()) parts.push(codeSpan(content));
        index = close + length;
        textStart = index;
    }
    parts.push(inlineText(clean.slice(textStart)));
    return parts.join('');
}

/** The start of the next backtick run of exactly `length` at or after `from`, or -1. */
function findClosingRun(text: string, from: number, length: number): number {
    let index = from;
    while (index < text.length) {
        const start = text.indexOf('`', index);
        if (start === -1) return -1;
        let end = start;
        while (text[end] === '`') end++;
        if (end - start === length) return start;
        index = end;
    }
    return -1;
}

function plural(value: number, noun: string): string {
    return `${value.toLocaleString('en-US')} ${noun}${value === 1 ? '' : 's'}`;
}

function lineCounts(file: Pick<ReviewDigestFile, 'linesAdded' | 'linesRemoved'>): string {
    return `+${file.linesAdded.toLocaleString('en-US')}/−${file.linesRemoved.toLocaleString('en-US')}`;
}

function fileLine(file: ReviewDigestFile, tier: ReviewRiskTier): string {
    const status = file.status === 'modified' ? '' : `${file.status}, `;
    // Low-risk reasons restate the tier; high-risk reasons say why to look.
    const reason = tier === 'high' && file.reason ? `: ${REASON_LABEL[file.reason]}` : '';
    return `  - ${codeSpan(file.path)} (${status}${lineCounts(file)})${reason}`;
}

function riskSection(digest: ReviewDigest): string[] {
    const lines = ['**Risk-tiered paths**', ''];
    let budget = REVIEW_DIGEST_MAX_LISTED_FILES;
    for (const tier of REVIEW_RISK_TIERS) {
        const { count, files } = digest.tiers[tier];
        if (!count) {
            lines.push(`- **${TIER_LABEL[tier]}**: none`);
            continue;
        }
        lines.push(`- **${TIER_LABEL[tier]}** (${plural(count, 'file')})`);
        const listed = files.slice(0, budget);
        budget -= listed.length;
        lines.push(...listed.map(file => fileLine(file, tier)));
        if (count > listed.length) lines.push(`  - …and ${(count - listed.length).toLocaleString('en-US')} more`);
    }
    const { count, entries, incomplete } = digest.newDependencies;
    if (count) {
        const listed = entries.slice(0, MAX_LISTED_DEPENDENCIES).map(entry => `${codeSpan(entry.name)} in ${codeSpan(entry.manifest)}`);
        const more = count > listed.length ? `, …and ${(count - listed.length).toLocaleString('en-US')} more` : '';
        lines.push('', `**New dependencies** (${count.toLocaleString('en-US')}): ${listed.join(', ')}${more}`);
    }
    if (incomplete) {
        lines.push('', '**New dependency coverage incomplete:** Some changed manifests could not be fully examined. Additional dependencies may be present.');
    }
    return lines;
}

function commandLabel(command: string): string {
    return command.length <= MAX_COMMAND_LABEL_LENGTH ? command : `${command.slice(0, MAX_COMMAND_LABEL_LENGTH - 1).trimEnd()}…`;
}

function validationSection(digest: ReviewDigest): string[] {
    const validation = digest.validation;
    // Nothing to show where no validation command is configured or none ran.
    if (!validation?.commands.length) return [];
    const listed = validation.commands.slice(0, MAX_LISTED_COMMANDS)
        .map(entry => `- [${entry.index + 1}] ${codeSpan(commandLabel(entry.command))}: ${describeRepositoryValidationStatus(entry)}`);
    const more = validation.commands.length - listed.length;
    return ['', `**Validation evidence** (${validation.overall})`, '', ...listed, ...(more > 0 ? [`- …and ${more} more`] : [])];
}

const STATUS_MARK: Record<AcceptanceCriterionStatus, string> = { met: '✅', not_met: '❌', not_applicable: '➖', not_addressed: '⚠️' };

function acceptanceSection(digest: ReviewDigest, links?: WorkspaceLinkContext): string[] {
    if (digest.acceptanceCoverage) {
        const source = digest.acceptanceCoverage === 'checklist_unavailable' ? 'The issue checklist' : "The agent's report";
        return ['**Acceptance criteria coverage incomplete**', '',
            `${source} exceeded the parsing budget. No acceptance result was inferred.`, ''];
    }
    const results = digest.acceptanceCriteria;
    if (!results?.length) return [];
    const met = results.filter(result => result.status === 'met').length;
    const lines = results.map(result => {
        const evidence = result.evidence
            ? ` — ${links ? rewriteWorkspaceLinks(result.evidence, links, inlineMarkdown) : inlineMarkdown(result.evidence)}`
            : '';
        return `- ${STATUS_MARK[result.status]} **${result.id}** (${ACCEPTANCE_CRITERION_STATUS_LABEL[result.status]}): ${codeSpan(result.text)}${evidence}`;
    });
    return [`**Acceptance criteria** (${met} of ${results.length} met, as stated by the agent)`, '', ...lines, ''];
}

/** The digest section, ending in a blank line like the other completion parts; empty without a digest. */
export function renderReviewDigest(digest: ReviewDigest | null | undefined, links?: WorkspaceLinkContext): string {
    if (!digest) return '';
    const { files, linesAdded, linesRemoved } = digest.size;
    const lines = [
        '### Review digest',
        '',
        ...acceptanceSection(digest, links),
        ...riskSection(digest),
        ...validationSection(digest),
        '',
        `**Diff size:** ${plural(files, 'file')} changed, ${lineCounts({ linesAdded, linesRemoved })} lines`,
    ];
    return `${redactSecrets(lines.join('\n'))}\n\n`;
}

/** One line for the timeline event. */
export function summarizeReviewDigest(digest: ReviewDigest): string {
    const tiers = REVIEW_RISK_TIERS.map(tier => `${digest.tiers[tier].count} ${tier}`).join(', ');
    const dependencies = digest.newDependencies.count ? `; ${plural(digest.newDependencies.count, 'new dependency').replace(/dependencys$/, 'dependencies')}` : '';
    const dependencyCoverage = digest.newDependencies.incomplete ? '; new dependency coverage incomplete' : '';
    const validation = digest.validation ? `; validation ${digest.validation.overall}` : '';
    const criteria = digest.acceptanceCoverage
        ? '; acceptance criteria coverage incomplete'
        : digest.acceptanceCriteria?.length
            ? `; ${digest.acceptanceCriteria.filter(result => result.status === 'met').length}/${digest.acceptanceCriteria.length} acceptance criteria met`
            : '';
    return `Review digest: ${plural(digest.size.files, 'file')} (${lineCounts(digest.size)}): ${tiers} risk${dependencies}${dependencyCoverage}${validation}${criteria}`;
}
