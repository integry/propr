import { setTimeout as delay } from 'node:timers/promises';
import type { Sprite } from '@fly/sprites';
import { startupStep } from '../startupStep.js';
import { stopV2 } from './spritesV2.js';

/** Restarts a Sprite and waits until a new boot is observed, retrying the request once. */
export async function restart(sprite: Sprite, signal: AbortSignal, version: 1 | 2) {
    const probe = async (file: string, parent: AbortSignal) => {
        const attempt = AbortSignal.any([parent, AbortSignal.timeout(5000)]);
        const result = await startupStep(attempt, () => sprite.execFile('cat', [file], { cwd: '/', signal: attempt, timeout: 5000 }));
        if (result.exitCode !== 0) throw new Error('Sprite restart probe failed');
        return result.stdout.toString().trim();
    };
    const bootFile = '/proc/sys/kernel/random/boot_id';
    const id = await probe(bootFile, signal).catch(() => '');
    const validId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    const useBootId = validId.test(id);
    const started = performance.now();
    for (let request = 0; request < 2; request++) {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        if (version === 2) await stopV2(sprite, requestSignal);
        else {
            try { await startupStep(requestSignal, () => sprite.restart()); }
            catch { signal.throwIfAborted(); } // Even a failed response can accompany a successful restart.
        }
        const until = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
        while (!until.aborted) {
            const elapsed = performance.now() - started;
            const value = await probe(useBootId ? bootFile : '/proc/uptime', until).catch(() => '');
            if (useBootId) {
                if (validId.test(value) && value.toLowerCase() !== id.toLowerCase()) return;
            } else {
                // /proc/uptime truncates to hundredths. Require a boot after the first request.
                const uptime = value.split(/\s+/)[0];
                if (/^\d+(?:\.\d+)?$/.test(uptime) && Number(uptime) * 1000 + 10 < elapsed) return;
            }
            await delay(1000, undefined, { signal: until }).catch(error => { if (!until.aborted) throw error; });
        }
        signal.throwIfAborted();
    }
    throw new Error('Could not verify Sprite restart after two attempts');
}
