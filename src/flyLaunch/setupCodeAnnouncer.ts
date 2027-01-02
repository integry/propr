/**
 * Prints the one-time setup code of a Fly dashboard launch (#3827) to the
 * logs, and keeps reprinting it until the instance is claimed (#4112).
 *
 * Fly's Live Logs view shows only recent lines, so a code printed once at
 * boot has often scrolled away by the time the deploy finishes. While the
 * wizard waits for its claim, the same banner block is logged again every
 * interval so it stays near the end of the logs.
 *
 * The plain code is kept only in memory (setupAccess.ts stores its hash) and
 * dropped as soon as the instance is claimed or the announcer stops. A
 * successful claim through `reportClaims` stops the announcer at once, not at
 * the next interval. The timer is unref'd, so it never keeps the process alive.
 */
import { formatSetupCode, type SetupAccess } from './setupAccess.js';

export const SETUP_CODE_REPRINT_INTERVAL_MS = 60_000;

export interface SetupCodeAnnouncer {
    /** The code was claimed: stop reprinting, forget the code and say so once. */
    claimed(): void;
    /** Stop reprinting and forget the code (wizard finished or shutting down). */
    stop(): void;
}

export interface AnnounceSetupCodeOptions {
    access: Pick<SetupAccess, 'issueCode' | 'claimed'>;
    publicUrl: string;
    log: (message: string) => void;
    intervalMs?: number;
}

export const claimedSetupMessage = (publicUrl: string): string =>
    `fly-launch: setup at ${publicUrl}/setup was already claimed by a browser; continue there`;

function printBanner(log: (message: string) => void, code: string, publicUrl: string): void {
    log('fly-launch: ======================================================');
    log(`fly-launch: ProPR setup code: ${formatSetupCode(code)}`);
    log(`fly-launch: open ${publicUrl}/setup and enter it to set up this instance.`);
    log('fly-launch: ======================================================');
}

/**
 * Issue this boot's code and print it, then reprint it every interval until
 * it is claimed. When the instance is already claimed, say so once instead.
 */
export function announceSetupCode(options: AnnounceSetupCodeOptions): SetupCodeAnnouncer {
    const { access, publicUrl, log } = options;
    let code = access.issueCode();
    if (!code) {
        log(claimedSetupMessage(publicUrl));
        return { claimed() {}, stop() {} };
    }
    printBanner(log, code, publicUrl);
    let timer: NodeJS.Timeout | undefined = setInterval(() => {
        if (!code) return;
        if (access.claimed()) return claimed();
        printBanner(log, code, publicUrl);
    }, options.intervalMs ?? SETUP_CODE_REPRINT_INTERVAL_MS);
    timer.unref();
    function stop(): void {
        if (timer) clearInterval(timer);
        timer = undefined;
        code = null;
    }
    function claimed(): void {
        // Only while still announcing: once stopped (or already reported) there is nothing to say.
        if (!code) return;
        stop();
        log(claimedSetupMessage(publicUrl));
    }
    return { claimed, stop };
}

export const issuedSetupMessage = (publicUrl: string): string =>
    `fly-launch: open ${publicUrl}/setup and enter the setup code shown in your ProPR account; no code is printed here`;

/**
 * Hosted Lite: the code was issued by ProPR hosting and only its digest is on
 * this Machine (setupAccess.ts). Arm it and say where to enter it, once; the
 * code itself is never logged.
 */
export function announceIssuedSetupCode(options: Omit<AnnounceSetupCodeOptions, 'access' | 'intervalMs'> & { access: Pick<SetupAccess, 'armIssuedCode'> }): SetupCodeAnnouncer {
    const { access, publicUrl, log } = options;
    if (!access.armIssuedCode()) {
        log(claimedSetupMessage(publicUrl));
        return { claimed() {}, stop() {} };
    }
    log(issuedSetupMessage(publicUrl));
    let open = true;
    return {
        claimed() {
            if (!open) return;
            open = false;
            log(claimedSetupMessage(publicUrl));
        },
        stop() { open = false; },
    };
}

/**
 * The same access, whose successful claims stop the announcer immediately:
 * the code is dropped, the timer cleared and the claim reported once, even
 * when the wizard finishes before the next interval.
 */
export function reportClaims<T extends Pick<SetupAccess, 'claim'>>(access: T, announcer: Pick<SetupCodeAnnouncer, 'claimed'>): T {
    return {
        ...access,
        claim(code: string) {
            const result = access.claim(code);
            if (result.ok) announcer.claimed();
            return result;
        },
    };
}
