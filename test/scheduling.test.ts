import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
    parseResetTimeFromMessage,
    calculateNextRoundHourPlus2Minutes,
    formatRetryTime,
    hoursUntil
} from '../packages/core/src/utils/scheduling.js';

describe('scheduling utilities', () => {
    describe('parseResetTimeFromMessage', () => {
        it('should parse "resets 1am (UTC)" format', () => {
            const result = parseResetTimeFromMessage('Limit reached · resets 1am (UTC) · /upgrade to Max 20x or add funds');
            assert.ok(result !== null, 'Should return a timestamp');
            const date = new Date(result * 1000);
            assert.strictEqual(date.getUTCHours(), 1);
            assert.strictEqual(date.getUTCMinutes(), 0);
        });

        it('should parse "resets 12pm (UTC)" format (noon)', () => {
            const result = parseResetTimeFromMessage('resets 12pm (UTC)');
            assert.ok(result !== null, 'Should return a timestamp');
            const date = new Date(result * 1000);
            assert.strictEqual(date.getUTCHours(), 12);
            assert.strictEqual(date.getUTCMinutes(), 0);
        });

        it('should parse "resets 12am (UTC)" format (midnight)', () => {
            const result = parseResetTimeFromMessage('resets 12am (UTC)');
            assert.ok(result !== null, 'Should return a timestamp');
            const date = new Date(result * 1000);
            assert.strictEqual(date.getUTCHours(), 0);
            assert.strictEqual(date.getUTCMinutes(), 0);
        });

        it('should parse "resets 3:30pm (UTC)" format with minutes', () => {
            const result = parseResetTimeFromMessage('resets 3:30pm (UTC)');
            assert.ok(result !== null, 'Should return a timestamp');
            const date = new Date(result * 1000);
            assert.strictEqual(date.getUTCHours(), 15);
            assert.strictEqual(date.getUTCMinutes(), 30);
        });

        it('should return null for unparseable message', () => {
            const result = parseResetTimeFromMessage('unknown message format');
            assert.strictEqual(result, null);
        });

        it('should return null for empty message', () => {
            const result = parseResetTimeFromMessage('');
            assert.strictEqual(result, null);
        });

        it('should handle case insensitivity', () => {
            const result = parseResetTimeFromMessage('RESETS 5AM (UTC)');
            assert.ok(result !== null, 'Should return a timestamp');
            const date = new Date(result * 1000);
            assert.strictEqual(date.getUTCHours(), 5);
        });

        const now = Date.UTC(2026, 10, 16, 16, 57);
        const iso = (message: string) => {
            const result = parseResetTimeFromMessage(message, now);
            return result === null ? null : new Date(result * 1000).toISOString();
        };

        it('uses the reset day of a weekly limit instead of a time later today', () => {
            assert.strictEqual(iso("You've hit your weekly limit · resets Nov 20, 1am (UTC)"), '2026-11-20T01:00:00.000Z');
            assert.strictEqual(iso('Weekly limit reached ∙ resets Nov 20 at 10am'), '2026-11-20T10:00:00.000Z');
        });

        it('keeps a five-hour limit at its next time of day', () => {
            assert.strictEqual(iso('5-hour limit reached ∙ resets 7pm (UTC)'), '2026-11-16T19:00:00.000Z');
            assert.strictEqual(iso('Limit reached · resets 1am (UTC)'), '2026-11-17T01:00:00.000Z');
        });

        it('picks the reset of the limit that was hit when several are listed', () => {
            assert.strictEqual(iso('Session 80% · resets 7pm (UTC) · You have reached your weekly limit · resets Nov 21, 3pm (UTC)'), '2026-11-21T15:00:00.000Z');
            assert.strictEqual(iso("You've hit your session limit · resets 7pm (UTC) · Weekly 40% · resets Nov 21, 3pm (UTC)"), '2026-11-16T19:00:00.000Z');
        });

        it('converts a named time zone and rolls a past date into next year', () => {
            assert.strictEqual(iso('resets 5pm (Europe/Riga)'), '2026-11-17T15:00:00.000Z');
            assert.strictEqual(iso('resets Jan 2, 1am (UTC)'), '2027-01-02T01:00:00.000Z');
        });

        it('finds the next early-morning reset in a zone ahead of UTC whose local date differs', () => {
            // 16:57 UTC is 18:57 in Riga: today's 1am there (Nov 15 23:00 UTC) has passed.
            assert.strictEqual(iso('resets 1am (Europe/Riga)'), '2026-11-16T23:00:00.000Z');
            assert.strictEqual(iso('resets 1:30am (Asia/Tokyo)'), '2026-11-17T16:30:00.000Z');
            // 23:30 UTC is already Nov 17 in Riga; its 1am is 1.5 hours away.
            const lateNow = Date.UTC(2026, 10, 16, 22, 30);
            assert.strictEqual(parseResetTimeFromMessage('resets 1am (Europe/Riga)', lateNow), Date.UTC(2026, 10, 16, 23, 0) / 1000);
            // A zone behind UTC: 02:00 UTC on Nov 17 is still Nov 16 evening in New York.
            assert.strictEqual(parseResetTimeFromMessage('resets 11pm (America/New_York)', Date.UTC(2026, 10, 17, 2, 0)), Date.UTC(2026, 10, 17, 4, 0) / 1000);
        });

        it('reads a dated reset in the zone\'s calendar year when it differs from UTC\'s', () => {
            // New Year in UTC is still Dec 31, 2026 evening in New York: the reset is 4 hours away.
            const newYearUtc = Date.UTC(2027, 0, 1, 0, 0);
            assert.strictEqual(
                new Date(parseResetTimeFromMessage('resets Dec 31, 11pm (America/New_York)', newYearUtc)! * 1000).toISOString(),
                '2027-01-01T04:00:00.000Z'
            );
            // Still Dec 31 in UTC but already New Year in Tokyo.
            const newYearTokyo = Date.UTC(2026, 11, 31, 16, 0);
            assert.strictEqual(
                new Date(parseResetTimeFromMessage('resets Jan 1, 5am (Asia/Tokyo)', newYearTokyo)! * 1000).toISOString(),
                '2026-12-31T20:00:00.000Z'
            );
        });

        it('keeps a just-elapsed time-only reset rather than moving it to tomorrow', () => {
            const reset = Date.UTC(2026, 11, 25, 0, 30);
            for (const elapsed of [0, 7_000, 3 * 60_000, 5 * 60_000]) {
                assert.strictEqual(parseResetTimeFromMessage('Limit reached · resets 12:30am (UTC)', reset + elapsed), reset / 1000);
            }
            assert.strictEqual(parseResetTimeFromMessage('resets 12:30am (UTC)', reset + 5 * 60_000 + 1), reset / 1000 + 86_400);
        });

        it('uses the previous local day within the grace across midnight and preserves a future rollover', () => {
            const now = Date.UTC(2026, 11, 25, 0, 1, 7);
            assert.strictEqual(parseResetTimeFromMessage('resets 11:58pm (UTC)', now), Date.UTC(2026, 11, 24, 23, 58) / 1000);
            assert.strictEqual(parseResetTimeFromMessage('resets 12:30am (UTC)', Date.UTC(2026, 11, 24, 23, 59)), Date.UTC(2026, 11, 25, 0, 30) / 1000);
            const rigaMidnight = Date.UTC(2026, 11, 24, 22, 1, 7);
            assert.strictEqual(parseResetTimeFromMessage('resets 11:58pm (Europe/Riga)', rigaMidnight), Date.UTC(2026, 11, 24, 21, 58) / 1000);
            assert.strictEqual(parseResetTimeFromMessage('resets 12:30am (Europe/Riga)', rigaMidnight), Date.UTC(2026, 11, 24, 22, 30) / 1000);
        });

        it('measures elapsed grace in real time across DST transitions', () => {
            // 1:55am EST is five real minutes before 3:00am EDT.
            assert.strictEqual(parseResetTimeFromMessage('resets 1:55am (America/New_York)', Date.UTC(2026, 2, 8, 7)), Date.UTC(2026, 2, 8, 6, 55) / 1000);
            // After the fall-back hour, 2:05am EST is seven UTC hours and five minutes.
            assert.strictEqual(parseResetTimeFromMessage('resets 2:05am (America/New_York)', Date.UTC(2026, 10, 1, 7, 7)), Date.UTC(2026, 10, 1, 7, 5) / 1000);
            // During the repeated hour, 1:30am has two actual UTC instants;
            // the next day's reset must not win merely because the first passed.
            assert.strictEqual(parseResetTimeFromMessage('resets 1:30am (America/New_York)', Date.UTC(2026, 10, 1, 5, 30, 7)), Date.UTC(2026, 10, 1, 5, 30) / 1000);
            assert.strictEqual(parseResetTimeFromMessage('resets 1:30am (America/New_York)', Date.UTC(2026, 10, 1, 5, 50)), Date.UTC(2026, 10, 1, 6, 30) / 1000);
            assert.strictEqual(parseResetTimeFromMessage('resets 1:30am (America/New_York)', Date.UTC(2026, 10, 1, 6, 30, 7)), Date.UTC(2026, 10, 1, 6, 30) / 1000);
        });

        it('preserves dated resets and selects only the reported hit limit across elapsed and future clauses', () => {
            const now = Date.UTC(2026, 11, 25, 0, 30, 7);
            const elapsed = Date.UTC(2026, 11, 25, 0, 30) / 1000;
            const weekly = Date.UTC(2026, 11, 26, 12) / 1000;
            assert.strictEqual(parseResetTimeFromMessage('resets Dec 25, 12:30am (UTC)', now), elapsed);
            assert.strictEqual(parseResetTimeFromMessage('Session limit hit · resets 12:30am (UTC) · Weekly 80% · resets Dec 26, 12pm (UTC)', now), elapsed);
            assert.strictEqual(parseResetTimeFromMessage('Session 99% · resets 12:30am (UTC) · Weekly limit hit · resets Dec 26, 12pm (UTC)', now), weekly);
            assert.strictEqual(parseResetTimeFromMessage('Session 100% · resets 12:30am (UTC) · Weekly 100% · resets Dec 26, 12pm (UTC)', now), weekly);
        });
    });

    describe('calculateNextRoundHourPlus2Minutes', () => {
        it('should return a timestamp with minutes = 2', () => {
            const result = calculateNextRoundHourPlus2Minutes();
            const date = new Date(result * 1000);
            assert.strictEqual(date.getUTCMinutes(), 2);
            assert.strictEqual(date.getUTCSeconds(), 0);
        });

        it('should return a time in the future', () => {
            const result = calculateNextRoundHourPlus2Minutes();
            const resultMs = result * 1000;
            const nowMs = Date.now();
            assert.ok(resultMs > nowMs, 'Result should be in the future');
        });
    });

    describe('formatRetryTime', () => {
        it('should format timestamp as readable time', () => {
            // Create a specific timestamp: 2024-01-15 01:02:00 UTC
            const date = new Date(Date.UTC(2024, 0, 15, 1, 2, 0));
            const timestamp = Math.floor(date.getTime() / 1000);
            const result = formatRetryTime(timestamp);
            assert.ok(result.includes('1:02'), `Expected "1:02" in "${result}"`);
            assert.ok(result.includes('AM'), `Expected "AM" in "${result}"`);
            assert.ok(result.includes('UTC'), `Expected "UTC" in "${result}"`);
        });

        it('adds the date for a reset more than a day away', () => {
            const now = Date.UTC(2026, 10, 16, 16, 57);
            const weekly = Math.floor(Date.UTC(2026, 10, 20, 1, 0) / 1000);
            assert.strictEqual(formatRetryTime(weekly, now), 'Nov 20, 1:00 AM UTC');
            assert.strictEqual(formatRetryTime(Math.floor(Date.UTC(2026, 10, 16, 19, 0) / 1000), now), '7:00 PM UTC');
        });

        it('should handle PM times', () => {
            const date = new Date(Date.UTC(2024, 0, 15, 14, 30, 0));
            const timestamp = Math.floor(date.getTime() / 1000);
            const result = formatRetryTime(timestamp);
            assert.ok(result.includes('2:30'), `Expected "2:30" in "${result}"`);
            assert.ok(result.includes('PM'), `Expected "PM" in "${result}"`);
        });
    });

    describe('hoursUntil', () => {
        it('should return positive hours for future timestamp', () => {
            const futureTimestamp = Math.floor(Date.now() / 1000) + 3600 * 2; // 2 hours from now
            const result = hoursUntil(futureTimestamp);
            assert.ok(result > 1.9 && result < 2.1, `Expected ~2 hours, got ${result}`);
        });

        it('should return 0 for past timestamp', () => {
            const pastTimestamp = Math.floor(Date.now() / 1000) - 3600; // 1 hour ago
            const result = hoursUntil(pastTimestamp);
            assert.strictEqual(result, 0);
        });

        it('should handle fractional hours', () => {
            const futureTimestamp = Math.floor(Date.now() / 1000) + 1800; // 30 minutes from now
            const result = hoursUntil(futureTimestamp);
            assert.ok(result > 0.4 && result < 0.6, `Expected ~0.5 hours, got ${result}`);
        });
    });
});
