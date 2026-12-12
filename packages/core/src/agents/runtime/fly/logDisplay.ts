import { ExtensionStreamRedactor } from '../../../extensions/extensionOutput.js';

type Stream = 'stdout' | 'stderr';

/**
 * Turns a Fly Machine log line (`propr-stdout <json>` / `propr-stderr <json>`)
 * into redacted agent output for the run's display. Other log lines are ignored.
 * `observeStdout` sees each stdout line first (Claude's session and message
 * receipt times are captured before the authoritative files are fetched).
 */
export function flyLogDisplay(secrets: string[], write: (stream: Stream, text: string) => void, observeStdout?: (text: string) => void): (message: string) => void {
    const scrub = new ExtensionStreamRedactor(secrets);
    return message => {
        const match = /^propr-(stdout|stderr) (.*)$/.exec(message);
        if (!match) return;
        let line: unknown;
        try { line = JSON.parse(match[2]); } catch { return; }
        if (typeof line !== 'string') return;
        const clean = scrub.push(line) + scrub.finish() + '\n';
        const stream = match[1] as Stream;
        if (stream === 'stdout') observeStdout?.(clean);
        write(stream, clean);
    };
}
