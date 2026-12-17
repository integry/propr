import type { Sprite } from '@fly/sprites';

// The SDK drops backend on GET, expects a different checkpoint terminal event,
// and has no cold stop. Keep these requests on the same client as creation.
async function request(sprite: Sprite, path: string, signal: AbortSignal, body?: object) {
    const response = await fetch(`${sprite.client.baseURL}/v1/sprites/${encodeURIComponent(sprite.name)}${path}`, {
        method: path ? 'POST' : 'GET', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        headers: { Authorization: `Bearer ${sprite.client.token}`, 'Sprites-Api-Version': '2026-12-01',
            ...(body && { 'Content-Type': 'application/json' }) },
        body: JSON.stringify(body),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Sprites 2 request failed (HTTP ${response.status})`);
    }
    return response;
}

const SPRITES_1_ON_2 = 'This Sprite was created on Sprites 2, but Agent runtime settings select Sprites 1. '
    + 'Choose Sprites 2 in Settings → Maintenance → Agent runtime, or set your Fly organization’s default for new Sprites back to Sprites 1';

/**
 * With Sprites 1 selected, refuse a Sprite the organization created on Sprites 2 before any
 * setup runs on it (v1 provisioning would otherwise fail late on a v1-only call). Only an
 * explicit `sprites_2` backend counts: a failed or unversioned read keeps the Sprites 1 behaviour.
 */
export async function refuseSprites2(sprite: Sprite, signal: AbortSignal) {
    let backend: unknown;
    try {
        const response = await request(sprite, '', signal);
        backend = (await response.json().catch(() => null) as { backend?: unknown } | null)?.backend;
    } catch {
        signal.throwIfAborted();
        return;
    }
    if (backend === 'sprites_2') throw new Error(SPRITES_1_ON_2);
}

export async function verifySprites2(sprite: Sprite, signal: AbortSignal) {
    const response = await request(sprite, '', signal);
    const data = await response.json().catch(() => null) as { backend?: string; name?: string } | null;
    if (data?.backend !== 'sprites_2' || data.name !== sprite.name) {
        throw new Error('Expected Sprites 2. Check the organization default for new Sprites and the Sprites version in Agent runtime settings');
    }
}

type ProgressEvent = { type: string; data?: string; status?: string };

// Require a complete NDJSON response. Never surface provider bodies (including malformed lines).
async function progress(response: Response) {
    const events: ProgressEvent[] = [];
    for (const line of (await response.text()).split('\n')) {
        if (!line.trim()) continue;
        let event: ProgressEvent | undefined;
        try { event = JSON.parse(line); }
        catch { throw new Error('Malformed Sprites 2 progress event'); }
        if (typeof event?.type !== 'string' || event.type === 'error') throw new Error('Sprites 2 operation failed');
        events.push(event);
    }
    return events;
}

async function terminal(response: Response) {
    return (await progress(response)).at(-1);
}

// The checkpoint stream names the new checkpoint in an info event ("  ID: v1") and ends with
// {"type":"complete","data":"checkpoint created"}; an ID without that end is a truncated stream.
export async function checkpointV2(sprite: Sprite, comment: string, signal: AbortSignal) {
    const events = await progress(await request(sprite, '/checkpoint', signal, { comment }));
    const ids = events.flatMap(event => event.type === 'info' ? [event.data?.match(/^ {2}ID: (v[0-9]+)$/)?.[1]].filter(Boolean) as string[] : []);
    if (ids.length !== 1) throw new Error('Missing Sprites 2 checkpoint ID');
    if (events.at(-1)?.type !== 'complete') throw new Error('Incomplete Sprites 2 checkpoint');
    return ids[0];
}

export async function restoreV2(sprite: Sprite, id: string, signal: AbortSignal) {
    const event = await terminal(await request(sprite, `/checkpoints/${encodeURIComponent(id)}/restore`, signal));
    if (event?.type !== 'complete') throw new Error('Incomplete Sprites 2 checkpoint restore');
}

export async function stopV2(sprite: Sprite, signal: AbortSignal) {
    const event = await terminal(await request(sprite, '/stop', signal, { cold: true, force: true }));
    if (event?.type !== 'sprite_stopped' || event.status !== 'stopped') throw new Error('Unconfirmed Sprites 2 cold stop');
}

export async function privateDirectoryV2(sprite: Pick<Sprite, 'execFile'>, dir: string, signal: AbortSignal) {
    await sprite.execFile('sudo', ['-n', 'mkdir', '-m', '700', '--', dir], { cwd: '/', signal, timeout: 30_000 });
}

// No filesystem reads on v2. Read as the ordinary SDK user, without sudo;
// only FileNotFoundError maps to missing, not permission errors or a lost stream.
const readResult = `import shutil, sys
try:
    f = open(sys.argv[1], 'rb')
except FileNotFoundError:
    sys.exit(44)
with f:
    shutil.copyfileobj(f, sys.stdout.buffer)`;

export async function readResultV2(sprite: Sprite, name: 'status' | 'result.bundle', signal: AbortSignal): Promise<Buffer | null> {
    try {
        const { stdout } = await sprite.execFile('/usr/bin/python3', ['-I', '-c', readResult, '/opt/propr/result/' + name],
            // SDK 0.3.0 implements 'buffer' but declares only string encodings.
            { cwd: '/', encoding: 'buffer' as BufferEncoding, maxBuffer: 256 * 1024 * 1024, timeout: 120_000, signal });
        if (!Buffer.isBuffer(stdout)) throw new Error('Expected binary Sprite result');
        return stdout;
    } catch (error) {
        if ((error as { exitCode?: number }).exitCode === 44) return null;
        throw new Error('Failed to read Sprites 2 result');
    }
}
