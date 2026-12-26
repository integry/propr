import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { githubTaskNavigation, githubTaskNavigationBlock } from '../packages/shared/src/githubCommentBadges.js';

const assetRoot = 'https://raw.githubusercontent.com/integry/propr/main/docs/static/img/github-comment-badges/';

test('review and task badges have static assets, accessible names, dark mode and fallback links', () => {
    const review = githubTaskNavigation('https://propr.example/tasks?task=review.1&view=details', 'View Task', 'review');
    const task = githubTaskNavigation('http://127.0.0.1:5173/base/tasks/task%2F2', 'View Task Progress');
    assert.ok(review && task);
    assert.equal(review.text, '[View Task](https://propr.example/tasks?task=review.1&amp;view=details)');
    assert.equal(task.text, '[View Task Progress](http://127.0.0.1:5173/base/tasks/task%2F2)');
    for (const [navigation, label, name, width] of [
        [review, 'View in ProPR', 'view-in-propr', '136'],
        [task, 'View task', 'view-task', '108'],
    ] as const) {
        assert.match(navigation.badge, /^<p align="right"><a href="https?:\/\//);
        assert.ok(navigation.badge.includes(`media="(prefers-color-scheme: dark)" srcset="${assetRoot}${name}-dark.svg"`));
        assert.ok(navigation.badge.includes(`src="${assetRoot}${name}-light.svg" alt="${label}" width="${width}" height="30"`));
        assert.ok(navigation.badge.endsWith('</picture></a></p>'));
        assert.equal((navigation.badge.match(/<a /g) ?? []).length, 1);
        assert.doesNotMatch(navigation.badge, /<(?:script|form|button)\b|\bon\w+\s*=|\bstyle=/i);
        for (const theme of ['light', 'dark']) {
            const svg = readFileSync(new URL(`../docs/static/img/github-comment-badges/${name}-${theme}.svg`, import.meta.url), 'utf8');
            assert.ok(svg.includes(`<title id="title">${label}</title>`));
            assert.ok(svg.includes(`width="${width}" height="30"`));
            assert.doesNotMatch(svg, /<(?:script|foreignObject|image)\b|\bon\w+\s*=|https?:\/\/(?!www\.w3\.org\/2000\/svg)/i);
        }
        // No per-instance or per-task values in the source URLs.
        for (const match of navigation.badge.matchAll(/(?:srcset|src)="([^"]+)"/g)) assert.ok(match[1].startsWith(assetRoot) && !match[1].includes('?'));
    }
});

test('non-task and unsafe URLs emit neither badge nor misleading fallback', () => {
    for (const url of [undefined, '', '//propr.example/tasks/1', 'javascript:alert(1)', 'data:text/html,hi', 'https://user:pass@propr.example/tasks/1', 'https://propr.example/undo?id=1', 'https://propr.example/tasks/new', 'https://propr.example/tasks/NEW', 'https://propr.example/tasks/%6Eew', 'https://propr.example/tasks/%4E%45%57?task=fixture', 'https://propr.example/tasks/%ZZ', 'https://propr.example/tasks/%C0%AF', 'https://propr.example/tasks?task=', 'https://propr.example/tasks/1" onclick="alert(1)', 'https://propr.example/tasks/1\n', 'https://propr.example\\tasks\\1']) {
        assert.equal(githubTaskNavigation(url, 'View Task'), null, String(url));
        assert.equal(githubTaskNavigationBlock(url, 'View Task'), '', String(url));
    }
});

test('dangerous URL characters are escaped and Markdown parentheses cannot break the fallback', () => {
    const navigation = githubTaskNavigation('https://propr.example/tasks/a(b)?view=%22%3E&x=1', 'View task');
    assert.ok(navigation);
    assert.equal(navigation.text, '[View task](https://propr.example/tasks/a%28b%29?view=%22%3E&amp;x=1)');
    assert.match(navigation.badge, /href="https:\/\/propr\.example\/tasks\/a\(b\)\?view=%22%3E&amp;x=1"/);
    assert.equal((navigation.badge.match(/href=/g) ?? []).length, 1);
    assert.equal(githubTaskNavigationBlock('https://propr.example/tasks/a(b)?view=%22%3E&x=1', 'View task'), `${navigation.text}\n\n${navigation.badge}`);
});
