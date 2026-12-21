import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import nodemailer from 'nodemailer';
import {
    dotWakeRelayFrom, normalizeDotWakeRecipient, sendDotWakeEmail,
} from '../src/agents/dot/dotWakeTransport.js';

const env = {
    DOT_WAKE_FROM: 'wake@EXAMPLE.test',
    DOT_WAKE_SMTP_HOST: 'smtp.example.test',
    DOT_WAKE_SMTP_USER: 'dedicated-operator',
    DOT_WAKE_SMTP_PASSWORD: 'synthetic-only-secret',
};

test('relay setup is inert and opts out unless literal sender and all relay settings are present', () => {
    assert.equal(dotWakeRelayFrom({}), null);
    assert.equal(dotWakeRelayFrom(env), 'wake@example.test');
    assert.equal(dotWakeRelayFrom({ ...env, DOT_WAKE_SMTP_PORT: '465' }), 'wake@example.test');
    for (const [key, value] of [
        ['DOT_WAKE_FROM', 'Display <wake@example.test>'],
        ['DOT_WAKE_FROM', 'wake@example.test\r\n'],
        ['DOT_WAKE_FROM', 'wake@example.test,other@example.test'],
        ['DOT_WAKE_SMTP_HOST', 'smtps://smtp.example.test'],
        ['DOT_WAKE_SMTP_HOST', 'smtp.example.test\n'],
        ['DOT_WAKE_SMTP_USER', ''],
        ['DOT_WAKE_SMTP_PASSWORD', ' '],
        ['DOT_WAKE_SMTP_PORT', '0'],
        ['DOT_WAKE_SMTP_PORT', '465x'],
        ['DOT_WAKE_SMTP_PORT', '65536'],
    ]) assert.equal(dotWakeRelayFrom({ ...env, [key]: value }), null, key);
});

test('accepts a single bare Dotmail address and rejects lookalikes, lists and header injections', () => {
    assert.equal(normalizeDotWakeRecipient('worker-1@DOTMAIL.com'), 'worker-1@dotmail.com');
    for (const address of [
        undefined, '', 'worker@example.test', 'worker@dotmail.com.evil.test', 'worker@sub.dotmail.com', 'worker+queue@dotmail.com',
        'Worker <worker@dotmail.com>', 'worker@dotmail.com, worker2@dotmail.com', 'worker@dotmail.com\r\nBcc:x@example.test',
        ' worker@dotmail.com', 'worker@dotmail.com\n', 'worker@dotmail.com\u0000', '.worker@dotmail.com', 'worker..two@dotmail.com',
    ]) assert.equal(normalizeDotWakeRecipient(address), null);
});

test('the external transport authenticates over mandatory TLS and sends a fixed, private nudge', async t => {
    const savedEnv = Object.fromEntries([...Object.keys(env), 'DOT_WAKE_SMTP_PORT'].map(k => [k, process.env[k]]));
    t.after(() => {
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    Object.assign(process.env, env, { DOT_WAKE_SMTP_PORT: '587' });
    const sending = t.mock.fn(async (_value: unknown) => ({ accepted: ['worker@dotmail.com'], rejected: [] as string[] }));
    const create = t.mock.method(nodemailer, 'createTransport', (_options: unknown) => ({ sendMail: sending }));
    await assert.rejects(sendDotWakeEmail('other@example.test'), /not configured/);
    assert.equal(create.mock.callCount(), 0);

    await sendDotWakeEmail('worker@DOTMAIL.COM');
    assert.deepEqual(create.mock.calls[0].arguments[0], {
        host: 'smtp.example.test', port: 587, secure: false, requireTLS: true,
        tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
        auth: { user: env.DOT_WAKE_SMTP_USER, pass: env.DOT_WAKE_SMTP_PASSWORD },
        forceAuth: true, disableFileAccess: true, disableUrlAccess: true,
        connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 10_000,
    });
    const { signal, ...message } = sending.mock.calls[0].arguments[0] as Record<string, unknown>;
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    assert.deepEqual(message, {
        from: 'wake@example.test', to: 'worker@dotmail.com',
        envelope: { from: 'wake@example.test', to: ['worker@dotmail.com'] },
        subject: 'ProPR queue wake', text: 'Check the ProPR queue for new work.',
    });

    process.env.DOT_WAKE_SMTP_PORT = '465';
    await sendDotWakeEmail('worker@dotmail.com');
    const tlsOptions = create.mock.calls[1].arguments[0] as Record<string, unknown>;
    assert.equal(tlsOptions.port, 465);
    assert.equal(tlsOptions.secure, true);

    sending.mock.mockImplementationOnce(async () => { throw new Error('Avoid leaking secret and address'); });
    await assert.rejects(sendDotWakeEmail('worker@dotmail.com'), { message: 'Dot wake email delivery failed' });
    sending.mock.mockImplementationOnce(async () => ({ accepted: [], rejected: ['worker@dotmail.com'] }));
    await assert.rejects(sendDotWakeEmail('worker@dotmail.com'), { message: 'Dot wake email delivery failed' });
});

test('real SMTP client does not send AUTH or mail when loopback relay refuses STARTTLS', { timeout: 15_000 }, async t => {
    const commands: string[] = [];
    const server = createServer(socket => {
        socket.setEncoding('utf8');
        let pending = '';
        socket.write('220 relay.local test relay\r\n');
        socket.on('data', data => {
            pending += data;
            let separator: number;
            while ((separator = pending.indexOf('\r\n')) >= 0) {
                const command = pending.slice(0, separator);
                pending = pending.slice(separator + 2);
                commands.push(command);
                if (/^EHLO /i.test(command)) socket.write('250-relay.local\r\n250 AUTH PLAIN\r\n');
                else socket.write('454 TLS unavailable\r\n');
            }
        });
    });
    server.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const relayEnv = { ...env, DOT_WAKE_SMTP_HOST: '127.0.0.1', DOT_WAKE_SMTP_PORT: String(address.port) };
    const savedEnv = Object.fromEntries(Object.keys(relayEnv).map(k => [k, process.env[k]]));
    t.after(() => {
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    Object.assign(process.env, relayEnv);
    await assert.rejects(sendDotWakeEmail('worker@dotmail.com'), { message: 'Dot wake email delivery failed' });
    assert.match(commands[0] ?? '', /^EHLO /i);
    assert.deepEqual(commands.slice(1), ['STARTTLS']);
});
