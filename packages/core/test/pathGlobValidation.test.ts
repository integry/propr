import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { parseRepositoryWorkflow } from '../src/workflow/repositoryWorkflow.js';

const require = createRequire(import.meta.url);
const Ajv = require('ajv');
const schema = JSON.parse(await readFile(new URL('../../../docs/static/schemas/repository-workflow.schema.json', import.meta.url), 'utf8'));
const validateSchema = new Ajv().compile(schema);

const fields = [
    { name: 'auto_merge.protected_paths', config: (paths: string[]) => ({ auto_merge: { protected_paths: paths } }) },
    { name: 'review.risk_paths', config: (paths: string[]) => ({ review: { risk_paths: paths } }) },
] as const;

const invalidPatterns: ReadonlyArray<[string, string]> = [
    ['/', 'nonempty repository-relative path'], ['.', 'nonempty repository-relative path'],
    ['./', 'nonempty repository-relative path'], ['/././', 'nonempty repository-relative path'],
    [' // ', 'nonempty repository-relative path'], [' .\\ ', 'nonempty repository-relative path'],
    ['!notes.md', "leading '!' negation"], ['./!notes.md', "leading '!' negation"],
    ['/./!notes.md', "leading '!' negation"], ['\\!notes.md', "leading '!' negation"],
    ['docs/{guide,notes}.md', 'braces outside a character class'],
    ['docs/guide}.md', 'braces outside a character class'],
    ['docs/{guide.md', 'braces outside a character class'],
    ['docs/[guide{.md', 'braces outside a character class'],
];

for (const field of fields) {
    test(`${field.name}: unsupported syntax is rejected with a path-specific diagnostic`, () => {
        for (const [pattern, reason] of invalidPatterns) {
            // Validate benign configuration values only; no merge decision or service interaction.
            const candidate = field.config(['docs/overview.md', pattern]);
            assert.throws(() => parseRepositoryWorkflow(JSON.stringify(candidate)), (error: unknown) =>
                error instanceof Error && error.message.includes(`${field.name}[1]`) && error.message.includes(reason), pattern);
            assert.equal(validateSchema(candidate), false, `editor schema: ${JSON.stringify(pattern)}`);
        }
    });

    test(`${field.name}: existing positive glob grammar and literal character classes remain valid`, () => {
        const patterns = [
            '/docs/**', './docs/*.md', 'docs/guide-?.md', '**', 'docs/notes/', 'docs\\guide.md',
            'docs/[a-z].md', 'docs/[!a].md', 'docs/[^a].md', 'docs/guide[{]draft[}].md',
            'docs/[{}].md', 'docs/[]x].md', 'docs/open[', 'docs/[]', 'docs/!notes.md',
        ];
        const candidate = field.config(patterns);
        assert.deepEqual(parseRepositoryWorkflow(JSON.stringify(candidate)), candidate);
        assert.equal(validateSchema(candidate), true);
        assert.deepEqual(parseRepositoryWorkflow(JSON.stringify(field.config([]))), field.config([]));
    });
}
