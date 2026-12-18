import { DOT_CHECKOUT_TEXT_LIMITS as limits, DotCheckoutTreePolicyError, listDotCheckoutTextFiles, readDotCheckoutTextFile, type DotCheckoutPin } from '@propr/core';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { DotCheckoutAdmission } from './dotCheckoutAdmission.js';

const fields = {
  repository: z.string().max(255).regex(/^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/).transform(value => value.toLowerCase()),
  id: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  lease: z.string().regex(/^[a-f0-9]{64}$/),
  baseSha: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
};
type CheckoutInput = { [Key in keyof typeof fields]: z.output<(typeof fields)[Key]> };
type ReadPin = (input: CheckoutInput) => Promise<DotCheckoutPin | null>;
type ReadSnapshot<T> = (worktree: string, sha: string, signal: AbortSignal) => Promise<T>;

const MAX_READ_MS = 10_000;
const REPO_SNAPSHOT_UNAVAILABLE = 'Pinned checkout is unavailable for this assignment or file.';
const REPO_SNAPSHOT_INELIGIBLE = 'Checkout export policy blocked this snapshot. No files were returned.';
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function registerDotCheckoutTools(server: McpServer, {
  admission, readPin, disconnected,
}: { admission: DotCheckoutAdmission; readPin: ReadPin; disconnected?: AbortSignal }): void {
  async function run<T extends object>(input: CheckoutInput, read: ReadSnapshot<T>) {
    const release = admission.reserve(input.id);
    if (!release) return failed('Another checkout read is in progress. Wait for it to finish before trying again.');
    try {
      const budget = AbortSignal.timeout(MAX_READ_MS);
      const signal = disconnected ? AbortSignal.any([budget, disconnected]) : budget;
      const context = await admission.open({ readPin: () => readPin(input), expectedBaseSha: input.baseSha, signal });
      const result = await read(context.worktree, context.pin.baseSha, signal).catch(error => {
        if (error instanceof DotCheckoutTreePolicyError) return null;
        throw error;
      });
      // Only a live assignment for this exact pin can distinguish a policy
      // refusal from an unavailable checkout. Never reflect the original error.
      if (!await context.stillPinned()) return failed(REPO_SNAPSHOT_UNAVAILABLE);
      signal.throwIfAborted();
      if (result === null) return failed(REPO_SNAPSHOT_INELIGIBLE);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
    } catch {
      return failed(REPO_SNAPSHOT_UNAVAILABLE);
    } finally {
      release();
    }
  }

  server.registerTool('list_dot_checkout_files', {
    description: 'Fallback when your authorized direct checkout cannot supply the assigned commit. List one page of eligible tracked UTF-8 text files in the exact pinned execute checkout, using this assignment’s repository, id, live lease and baseSha. Copy nextCursor into the next call even if a page is empty; null means done.',
    inputSchema: z.object({
      ...fields, cursor: z.number().int().min(0).max(limits.maxCursor).optional(),
      limit: z.number().int().min(1).max(limits.maxPage).optional(),
    }).strict(),
    annotations,
  }, input => run(input, (tree, sha, signal) => listDotCheckoutTextFiles(tree, sha, signal, input)));

  server.registerTool('read_dot_checkout_file', {
    description: 'Read a bounded UTF-8 byte slice of one eligible tracked file from the same pinned execute checkout. Use its exact listed relative path, and copy nextOffset for later slices. Null nextOffset means end of this file. Does not read binaries, symlinks, live edits, or Git history.',
    inputSchema: z.object({
      ...fields, path: z.string().min(1).max(256), offset: z.number().int().min(0).max(limits.maxFileBytes).optional(),
      maxBytes: z.number().int().min(limits.minSlice).max(limits.maxSlice).optional(),
    }).strict(),
    annotations,
  }, input => run(input, (tree, sha, signal) => readDotCheckoutTextFile(tree, sha, signal, input)));
}

function failed(text: string) {
  return { isError: true as const, content: [{ type: 'text' as const, text }] };
}
