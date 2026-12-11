import type { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { isRunnerToInstanceMessage, type InstanceSideChannel } from '@propr/shared';

/**
 * The instance side of a runner channel over a byte stream carrying one JSON
 * message per line: a channel of the runner's SSH session (in the API process
 * holding it), or the internal WebSocket a worker in another process opens.
 */
export function createInstanceStreamChannel(stream: Duplex): InstanceSideChannel {
    const messageListeners: Array<Parameters<InstanceSideChannel['onMessage']>[0]> = [];
    const closeListeners: Array<(reason: string) => void> = [];
    const drainListeners: Array<() => void> = [];
    const drained = () => { for (const listener of drainListeners.splice(0)) listener(); };
    const decoder = new StringDecoder('utf8');
    let closed = false;
    let pending = '';

    const shut = (reason: string) => {
        if (closed) return;
        closed = true;
        stream.off('data', onData);
        stream.off('drain', drained);
        drained();
        for (const listener of closeListeners) listener(reason);
    };
    const onData = (chunk: Buffer | string) => {
        pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        let newline = pending.indexOf('\n');
        while (newline >= 0) {
            const line = pending.slice(0, newline).trim();
            pending = pending.slice(newline + 1);
            newline = pending.indexOf('\n');
            if (!line) continue;
            let message: unknown;
            try { message = JSON.parse(line); } catch { continue; }
            if (isRunnerToInstanceMessage(message)) for (const listener of messageListeners) listener(message);
        }
    };
    stream.on('data', onData);
    stream.on('end', () => shut('runner channel ended'));
    stream.on('close', () => shut('runner channel closed'));
    stream.on('error', (error: Error) => shut(error.message));
    stream.on('drain', drained);

    return {
        get closed() { return closed; },
        send(message) {
            if (!closed) stream.write(`${JSON.stringify(message)}\n`);
        },
        get bufferedBytes() { return stream.writableLength; },
        whenDrained(listener) {
            if (closed || !stream.writableNeedDrain) setImmediate(listener);
            else drainListeners.push(listener);
        },
        onMessage(listener) { messageListeners.push(listener); },
        onClose(listener) { closeListeners.push(listener); },
        close(reason = 'closed') {
            if (closed) return;
            shut(reason);
            stream.end();
            stream.destroy();
        },
    };
}
