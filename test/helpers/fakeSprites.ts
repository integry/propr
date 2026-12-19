import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Sprite } from '@fly/sprites';
import type { SpriteClient } from '../../packages/core/src/agents/runtime/sprites/spritesProvisioning.js';

async function* completed() { yield { type: 'complete' }; }

export class FakeSprite {
    files = new Map<string, Buffer>();
    baseline = new Map<string, Buffer>();
    launches: string[] = [];
    events: string[] = [];
    failRestore = false;
    failWipe = false;
    failExport = false;
    exitCode = 0;
    hold = false;
    pendingSpawn = false;
    private sessionRunning = false;
    private workdir?: string;
    private sessionCommand = '';
    private session?: EventEmitter;
    private gateWaiters = new Map<string, () => void>();
    /** Input paths whose launch session was let start the agent (its start gate opened while it waited). */
    agentStarts: string[] = [];
    /** Called for each file write before it lands; a test can hold a write (for example the start gate). */
    beforeWrite = async (_path: string) => {};
    exitBeforeOutputEnds = false;
    launched = Promise.withResolvers<void>();
    output = 'agent output';
    attachedOutput?: string;
    attachedStderr?: string;
    credential = '';
    stderr = '';
    networkPolicy: { rules: unknown[] } = { rules: [] };
    policies: Array<{ rules: unknown[] }> = [];
    failPolicy = false;
    constructor(readonly name: string) {}
    filesystem() {
        return {
            mkdir: async () => {},
            writeFile: async (p: string, b: string | Buffer) => {
                await this.beforeWrite(p);
                this.files.set(p, Buffer.from(b));
                this.gateWaiters.get(p)?.();
            },
            rm: async (p: string) => { for (const key of this.files.keys()) if (key.startsWith(p + '/')) this.files.delete(key); },
            readFile: async (p: string) => this.files.get(p) ?? null,
        };
    }
    bootId = randomUUID();
    async restart() { this.bootId = randomUUID(); this.events.push('restart'); }
    async updateNetworkPolicy(policy: { rules: unknown[] }) {
        if (this.failPolicy) throw new Error('policy update failed');
        this.events.push(policy.rules.length ? 'restrict' : 'open');
        this.policies.push(policy);
        this.networkPolicy = structuredClone(policy);
    }
    async getNetworkPolicy() { return structuredClone(this.networkPolicy); }
    async execFile(cmd: string, args: string[], _options?: { signal?: AbortSignal }) {
        if (cmd === 'cat' && args[0] === '/proc/sys/kernel/random/boot_id') return { exitCode: 0, stdout: this.bootId, stderr: '' };
        if (cmd === 'sudo' && args.join(' ') === '-n find /tmp -xdev -mindepth 1 -delete') {
            this.events.push('wipe');
            if (this.failWipe) throw new Error('wipe failed');
            for (const file of this.files.keys()) if (file.startsWith('/tmp/')) this.files.delete(file);
        }
        const action = args.includes('read-export') ? 'read-export' : args.at(-1);
        if (action === 'export' || action === 'read-export') this.events.push(action);
        if (action === 'export' && this.failExport) throw new Error('invalid export');
        const records = this.credential ? [{ index: 0, mtimeMs: Date.now(), content: Buffer.from(this.credential).toString('base64') }] : [];
        return { exitCode: 0, stdout: action === 'read-export' ? JSON.stringify(records) : '', stderr: '' };
    }
    async createCheckpoint() {
        this.events.push('checkpoint');
        this.baseline = new Map([...this.files].filter(([file]) => !file.startsWith('/tmp/')));
        return completed();
    }
    async listCheckpoints() { return [{ id: 'v1', comment: 'propr clean setup' }]; }
    async restoreCheckpoint(id: string) {
        if (id !== 'v1' || this.failRestore) throw new Error('restore failed');
        this.events.push('restore');
        this.files = new Map([...this.baseline, ...[...this.files].filter(([file]) => file.startsWith('/tmp/'))]);
        return completed();
    }
    async listSessions() {
        return this.sessionRunning ? [{ id: 'test-session', command: this.sessionCommand, workdir: this.workdir, tty: false, isActive: true }] : [];
    }
    async killSession(id: string) {
        if (id === 'test-session' && this.sessionRunning) {
            this.events.push('kill');
            this.session?.emit('exit', 137);
        }
        return { processAll: async () => {} };
    }
    spawn(_cmd: string, args: string[], options?: { sessionId?: string; cwd?: string }) {
        const cmd = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
            kill: () => setImmediate(() => cmd.emit('exit', 143)), close: () => {},
        });
        // A launch session starts inert, like scripts/sprites-launcher.py: the agent runs only once its start gate is written.
        let gate: Promise<boolean> | undefined;
        if (options?.sessionId === 'test-session') this.events.push('attach');
        else {
            const inputPath = args.at(-1)!;
            this.workdir = options?.cwd;
            this.sessionCommand = ['sudo', ...args].join(' ');
            this.session = cmd;
            this.launches.push(this.files.get(inputPath)!.toString());
            this.events.push('launch');
            const gatePath = inputPath + '.start';
            gate = new Promise<boolean>(resolve => {
                this.gateWaiters.set(gatePath, () => resolve(true));
                cmd.once('exit', () => resolve(false));
            }).then(opened => {
                this.gateWaiters.delete(gatePath);
                if (opened) {
                    this.agentStarts.push(inputPath);
                    this.launched.resolve();
                }
                return opened;
            });
        }
        this.sessionRunning = true;
        cmd.once('exit', (code: number) => { if (code >= 0) this.sessionRunning = false; });
        if (!gate) this.launched.resolve();
        setImmediate(async () => {
            if (this.pendingSpawn) {
                cmd.stdout.end();
                cmd.stderr.end();
                return;
            }
            cmd.emit('spawn');
            if (gate && !await gate) {
                cmd.stdout.end();
                cmd.stderr.end();
                return;
            }
            const output = options?.sessionId ? this.attachedOutput ?? this.output : this.output;
            const stderr = options?.sessionId ? this.attachedStderr ?? this.stderr : this.stderr;
            cmd.stdout.write(output.slice(0, 4));
            if (this.exitBeforeOutputEnds) {
                cmd.emit('exit', this.exitCode);
                setImmediate(() => {
                    cmd.stdout.end(output.slice(4));
                    setImmediate(() => cmd.stderr.end(stderr));
                });
                return;
            }
            cmd.stdout.end(output.slice(4));
            cmd.stderr.end(stderr);
            if (!this.hold) cmd.emit('exit', options?.sessionId ? 0 : this.exitCode);
        });
        return cmd;
    }
}

export class FakeSprites implements SpriteClient {
    loadVersion: SpriteClient['loadVersion'] = async () => 1;
    created: FakeSprite[] = [];
    deleted: string[] = [];
    setup = (_sprite: FakeSprite) => {};
    async createSprite(name: string): Promise<Sprite> {
        const sprite = new FakeSprite(name);
        this.setup(sprite);
        this.created.push(sprite);
        return sprite as unknown as Sprite;
    }
    async deleteSprite(name: string) { this.deleted.push(name); }
}

export class FakeSpriteOrganization extends FakeSprites {
    // Deliberately ignore the prefix to exercise the worker's own ownership check.
    async listAllSprites() {
        return this.created.filter(sprite => !this.deleted.includes(sprite.name)) as unknown as Sprite[];
    }
    async getSprite(name: string) {
        const sprite = (await this.listAllSprites()).find(s => s.name === name);
        if (!sprite) throw Object.assign(new Error('missing'), { statusCode: 404 });
        return sprite;
    }
}
