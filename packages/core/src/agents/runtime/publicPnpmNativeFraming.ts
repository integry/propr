/** Fixed bounded binary frame reader shared by trusted replay, receiver and
 * importer. Does not grant authority to consume unverified streams. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
export function requireNative(condition: unknown): asserts condition {
    if (!condition) throw new Error('Unsupported or invalid native pnpm replay');
}
export class ExactNativeInput {
    private chunk: Buffer = Buffer.alloc(0);
    private offset = 0;
    private done = false;
    private fetched = 0;
    private readonly iterator: AsyncIterator<Uint8Array>;
    constructor(input: AsyncIterable<Uint8Array>, private readonly signal: AbortSignal) { this.iterator = input[Symbol.asyncIterator](); }
    private async fill(): Promise<boolean> {
        this.signal.throwIfAborted();
        while (this.offset === this.chunk.length && !this.done) {
            const pending = this.iterator.next();
            const next = await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
                const abort = () => reject(new Error('Native replay input cancelled'));
                this.signal.addEventListener('abort', abort, { once: true });
                void Promise.resolve(pending).then(resolve, reject).finally(() => this.signal.removeEventListener('abort', abort));
                if (this.signal.aborted) abort();
            });
            this.signal.throwIfAborted();
            if (next.done) { this.done = true; break; }
            // stdin is bounded by the worker's fixed-size transport; decline
            // pathological tiny empty chunks or an oversized arbitrary frame.
            requireNative(next.value instanceof Uint8Array && next.value.byteLength <= MAX_FRAME_BYTES && ++this.fetched <= 1_000_000);
            this.chunk = Buffer.from(next.value);
            this.offset = 0;
        }
        return this.offset < this.chunk.length;
    }
    async read(size: number): Promise<Buffer> {
        requireNative(Number.isSafeInteger(size) && size > 0 && size <= MAX_FRAME_BYTES);
        const bytes = Buffer.allocUnsafe(size);
        let written = 0;
        while (written < size) {
            requireNative(await this.fill());
            const length = Math.min(size - written, this.chunk.length - this.offset);
            this.chunk.copy(bytes, written, this.offset, this.offset + length);
            this.offset += length;
            written += length;
        }
        return bytes;
    }
    async end(): Promise<boolean> { return !await this.fill(); }
    /** Best-effort cancel of an abandoned stream without waiting on a stuck
     * producer. The trusted launcher still owns actual process termination. */
    close(): void {
        if (this.done) return;
        this.done = true;
        try { void Promise.resolve(this.iterator.return?.()).catch(() => undefined); } catch { /* launcher owns cleanup */ }
    }
}
