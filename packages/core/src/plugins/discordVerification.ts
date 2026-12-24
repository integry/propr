import { createPublicKey, verify } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { PluginWebhookVerdict } from './pluginWebhooks.js';

/** Discord uses Ed25519 over ASCII timestamp + exact transmitted bytes. Node verifies the standard SPKI public key. */
export function verifyDiscordInteraction(key: string, headers: IncomingHttpHeaders, body: Buffer, now: number): PluginWebhookVerdict {
  const timestamp = headers['x-signature-timestamp'];
  const signature = headers['x-signature-ed25519'];
  if (!signature || !timestamp) return { ok: false, reason: 'missing_signature' };
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp) || typeof signature !== 'string' ||
    !/^[0-9a-f]{128}$/i.test(signature) || !/^[0-9a-f]{64}$/i.test(key)) return { ok: false, reason: 'bad_signature' };
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return { ok: false, reason: 'stale_timestamp' };
  try {
    const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key, 'hex')]), format: 'der', type: 'spki' });
    if (verify(null, Buffer.concat([Buffer.from(timestamp, 'ascii'), body]), publicKey, Buffer.from(signature, 'hex'))) return { ok: true };
  } catch { /* malformed configured key */ }
  return { ok: false, reason: 'bad_signature' };
}
