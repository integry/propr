import type { Redis } from 'ioredis';

export function supportsCooldownSpool(client: object): client is Pick<Redis, 'eval' | 'get'> {
    return 'eval' in client && typeof client.eval === 'function' && 'get' in client && typeof client.get === 'function';
}
