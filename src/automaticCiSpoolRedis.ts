import type { Redis } from 'ioredis';

export function supportsCooldownSpool(client: object): client is Pick<Redis, 'eval' | 'get'> {
    return 'eval' in client && typeof client.eval === 'function' && 'get' in client && typeof client.get === 'function';
}

type QueueConnection = { client?: Promise<unknown>; getBackend?: () => { client: Promise<unknown> } };

/** The queue's own Redis connection: BullMQ 6 exposes it on the backend, BullMQ 5 on the queue. */
export async function queueRedisConnection(queue: object): Promise<object | undefined> {
    const reader = queue as QueueConnection;
    const client = typeof reader.getBackend === 'function' ? reader.getBackend().client : reader.client;
    const redis = await client;
    return typeof redis === 'object' && redis !== null ? redis : undefined;
}
