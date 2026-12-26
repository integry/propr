import { test } from 'node:test';
import assert from 'node:assert';
import { sanitizeErrorMessage } from '../src/jobs/errorSanitizer.js';

test('sanitizeErrorMessage redacts authenticated GitHub remote URLs before posting errors', () => {
    const message = [
        'Repository integry/propr-routing is corrupted but has active worktrees: error: could not lock config file .git/config: File exists',
        "fatal: could not set 'remote.origin.url' to 'https://x-access-token:ghs_IsZU7NVBbpMggDIqNs1RN0QagmXhQr2cffSD@github.com/integry/propr-routing.git'",
    ].join('\n');

    const sanitized = sanitizeErrorMessage(message);

    assert.ok(!sanitized.includes('ghs_IsZU7NVBbpMggDIqNs1RN0QagmXhQr2cffSD'));
    assert.ok(!sanitized.includes('x-access-token:ghs_'));
    assert.ok(sanitized.includes('https://[REDACTED]@github.com/integry/propr-routing.git'));
});

test('sanitizeErrorMessage redacts standalone GitHub tokens', () => {
    const sanitized = sanitizeErrorMessage('failed with token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmn');

    assert.ok(!sanitized.includes('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmn'));
    assert.ok(sanitized.includes('[REDACTED_GITHUB_TOKEN]'));
});


test('sanitizeErrorMessage preserves the truncation suffix without splitting an emoji', () => {
    const prefix = 'Error: ' + 'x'.repeat(492);
    assert.equal(prefix.length, 499);
    assert.equal(sanitizeErrorMessage(`${prefix}🙂 more`), `${prefix}... [truncated]`);
    const fittingPair = `${prefix.slice(0, -1)}🙂`;
    assert.equal(fittingPair.length, 500);
    assert.equal(sanitizeErrorMessage(`${fittingPair} more`), `${fittingPair}... [truncated]`);
    assert.equal(sanitizeErrorMessage(fittingPair), fittingPair);
    assert.equal(sanitizeErrorMessage('修正🙂詳細', 3), '修正... [truncated]');
    assert.equal(sanitizeErrorMessage('修正🙂詳細', 4), '修正🙂... [truncated]');
    assert.equal(sanitizeErrorMessage(undefined), 'Unknown error');
    assert.equal(sanitizeErrorMessage('<html>Not Found</html>', 3), 'GitHub API resource not found (404)');
});
