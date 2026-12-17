import { Duplex } from 'node:stream';
import type { Sprite } from '@fly/sprites';
import { startupStep } from '../startupStep.js';
import { SPRITES_MCP_FORWARD_HOST, SPRITES_MCP_SSHD_PORT } from './spritesMcpForwardConfig.js';

// Sprites 2 has no proxyPort. Only carry the authenticated SSH connection,
// never a caller-selected destination. Neither side opens a new listener.
const bridge = `import os, select, socket, sys
with socket.create_connection(('${SPRITES_MCP_FORWARD_HOST}', ${SPRITES_MCP_SSHD_PORT}), timeout=10) as s:
    s.settimeout(None)
    while True:
        ready, _, _ = select.select([0, s], [], [])
        if 0 in ready:
            data = os.read(0, 32768)
            if not data: break
            s.sendall(data)
        if s in ready:
            data = s.recv(32768)
            if not data: break
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()`;

export async function openExecBridge(sprite: Partial<Pick<Sprite, 'spawn'>>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!sprite.spawn) throw new Error('Sprites 2 requires exec streams for SSH forwarding');
    const command = sprite.spawn('/usr/bin/python3', ['-I', '-c', bridge], { cwd: '/', tty: false });
    const socket = Duplex.from({ readable: command.stdout, writable: command.stdin });
    let failed!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
        failed = reject;
        command.once('spawn', resolve);
    });
    const stop = () => {
        failed(new Error('Sprites 2 SSH stream closed before connecting'));
        socket.destroy();
    };
    socket.on('error', stop);
    socket.once('close', () => {
        signal.removeEventListener('abort', stop);
        try { command.kill(); } catch { /* already stopped */ }
        command.close();
    });
    signal.addEventListener('abort', stop, { once: true });
    command.stderr.on('error', stop).resume();
    command.on('error', stop);
    command.once('exit', stop);
    try {
        await startupStep(AbortSignal.any([signal, AbortSignal.timeout(20_000)]), () => ready);
        if (socket.destroyed) throw new Error('Sprites 2 SSH stream closed');
        return socket;
    } catch (error) {
        socket.destroy();
        throw error;
    }
}
