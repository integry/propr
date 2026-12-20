import { isUtf8 } from 'node:buffer';

/**
 * Only the quota/history key ignores formatting. Preserve every non-whitespace
 * byte, including duplicate fields, escapes, numbers and whitespace in strings;
 * a parsed-and-reserialized object could collapse distinct inputs. The caller
 * still pins the original bytes for each probe and caps the input at 1 MiB.
 * No compact form means keep the existing raw digest.
 */
export function compactCodexUsageInput(input: Buffer): Buffer | undefined {
    let output: Buffer | undefined;
    let length = 0, quoted = false, escaped = false;
    for (let i = 0; i < input.length; i++) {
        const byte = input[i];
        if (quoted) {
            if (escaped) escaped = false;
            else if (byte === 0x5c) escaped = true;
            else if (byte === 0x22) quoted = false;
        } else if (byte === 0x22) {
            quoted = true;
        } else if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
            if (!output) {
                if (!isUtf8(input)) return;
                try {
                    const value: unknown = JSON.parse(input.toString('utf8'));
                    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
                } catch { return; }
                output = Buffer.allocUnsafe(input.length);
                length = input.copy(output, 0, 0, i);
            }
            continue;
        }
        if (output) output[length++] = byte;
    }
    return output?.subarray(0, length);
}

export function nonClaudeUsageFileLogin(provider: string, content: Buffer | undefined, raw: string | undefined,
    digest: (value: Buffer | undefined) => string | undefined): string | undefined {
    if (provider !== 'codex' || !content) return raw;
    return digest(compactCodexUsageInput(content)) ?? raw;
}
