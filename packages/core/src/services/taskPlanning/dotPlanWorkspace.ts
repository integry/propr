import { createHash } from 'node:crypto';
import { DOT_AGENT_PLAN_MAX_BYTES, DOT_AGENT_PLAN_MAX_FILES, type DotPlanFile } from '@propr/shared';
import { PLAN_IMPORT_SOURCE_FILE } from './planImport.js';
import {
  PLAN_FILE,
  PLAN_ORIGINAL_FILE,
  PLAN_TASKS_DIR,
  PLAN_VALIDATOR_FILE,
  PLAN_VALIDATOR_SCRIPT,
  validatePlanTaskFiles,
  validatePlanText,
} from './planValidation.js';

/** The planner already rejects individual workspace files above this size. Bound the total on the wire, too. */
export const DOT_PLAN_MAX_BYTES = DOT_AGENT_PLAN_MAX_BYTES;

export type DotPlanInput =
  | { kind: 'generate' }
  | { kind: 'import'; source: string }
  | { kind: 'repair'; original: string; document?: boolean; salvage?: boolean };

export interface DotPlanSnapshot {
  readonly kind: DotPlanInput['kind'];
  readonly inputDigest: string;
  readonly files: readonly DotPlanFile[];
}

/** Validate each bounded text before copying or writing anything. Reject ill-formed UTF-16. */
function measureText(text: unknown, remaining: number): number {
  if (typeof text !== 'string' || Buffer.byteLength(text) > remaining) {
    throw new Error('Dot plan workspace exceeds its text byte limit or contains non-text data.');
  }
  const bytes = Buffer.from(text);
  if (bytes.toString('utf8') !== text) throw new Error('Dot plan workspace contains invalid Unicode.');
  return bytes.length;
}

/**
 * Construct the exact scratch input from trusted planner data. Do not read the workspace,
 * recursive file entries, Git state, free-form metadata, or credentials.
 */
export function createDotPlanSnapshot(input: DotPlanInput, prompt: string): DotPlanSnapshot {
  const files: DotPlanFile[] = [{ path: PLAN_VALIDATOR_FILE, text: PLAN_VALIDATOR_SCRIPT }];
  switch (input.kind) {
    case 'generate':
      break;
    case 'import':
      files.push({ path: PLAN_IMPORT_SOURCE_FILE, text: input.source });
      break;
    case 'repair':
      if (input.salvage && !input.document) throw new Error('Dot plan salvage requires document mode.');
      files.push({ path: PLAN_FILE, text: input.original }, { path: PLAN_ORIGINAL_FILE, text: input.original });
      break;
  }
  let remaining = DOT_PLAN_MAX_BYTES;
  for (const { text } of files) remaining -= measureText(text, remaining);
  const digest = createHash('sha256')
    .update(JSON.stringify(['propr-dot-plan-v1', input.kind, input.kind === 'repair' && !!input.document, input.kind === 'repair' && !!input.salvage, prompt, files]))
    .digest('hex');
  const snapshot = { kind: input.kind, inputDigest: digest, files };
  if (Buffer.byteLength(JSON.stringify(snapshot)) > DOT_PLAN_MAX_BYTES) {
    throw new Error('Dot plan workspace exceeds its encoded payload byte limit.');
  }
  return snapshot;
}

function extractPlanFiles(entries: unknown, repair: boolean): DotPlanFile[] {
  if (!Array.isArray(entries) || entries.length > (repair ? 1 : DOT_AGENT_PLAN_MAX_FILES)) {
    throw new Error('Invalid Dot plan output file count.');
  }
  let remaining = DOT_PLAN_MAX_BYTES;
  const seen = new Set<string>();
  const files: DotPlanFile[] = [];
  for (const entry of entries) {
    const { path, text } = (entry || {}) as Partial<DotPlanFile>;
    const allowed = typeof path === 'string' && (repair ? path === PLAN_FILE : /^tasks\/[0-9]{3}\.json$/u.test(path) && !path.includes('\n'));
    if (!allowed || seen.has(path)) throw new Error('Unexpected or duplicate Dot plan output path.');
    remaining -= measureText(text, remaining);
    if (typeof text !== 'string') throw new Error('Invalid Dot plan output.');
    seen.add(path);
    files.push({ path, text });
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export type ValidatedDotPlanOutput =
  | { kind: 'no-import-items' }
  | { kind: 'plan'; files: readonly DotPlanFile[]; planText: string; taskCount: number };

/**
 * Check the result against the request digest, exact output slots, and ProPR's own
 * validator. The worker may copy only the normalized files to its private scratch
 * directory; the agent's copy of the input or validator is never trusted.
 */
export async function validateDotPlanOutput(
  input: DotPlanInput,
  prompt: string,
  inputDigest: unknown,
  entries: unknown,
): Promise<ValidatedDotPlanOutput> {
  if (inputDigest !== createDotPlanSnapshot(input, prompt).inputDigest) throw new Error('Dot plan input digest mismatch.');
  const files = extractPlanFiles(entries, input.kind === 'repair');
  if (Buffer.byteLength(JSON.stringify({ inputDigest, files })) > DOT_PLAN_MAX_BYTES) {
    throw new Error('Dot plan output exceeds its encoded payload byte limit.');
  }
  if (input.kind === 'repair') {
    const file = files[0];
    if (!file) throw new Error('Dot plan repair returned no plan file.');
    const report = await validatePlanText(file.text, input.original, { document: input.document, salvage: input.salvage });
    if (!report.valid) throw new Error('Dot plan repair failed ProPR validation.');
    return { kind: 'plan', files, planText: file.text, taskCount: report.taskCount };
  }
  if (input.kind === 'import' && !files.length) return { kind: 'no-import-items' };
  const expected = (index: number) => `${PLAN_TASKS_DIR}/${String(index + 1).padStart(3, '0')}.json`;
  if (!files.length || files.some(({ path }, index) => path !== expected(index))) {
    throw new Error('Dot plan task files must be consecutive, starting at tasks/001.json.');
  }
  const report = await validatePlanTaskFiles(
    Object.fromEntries(files.map(({ path, text }) => [path.slice(PLAN_TASKS_DIR.length + 1), text])),
    { importing: input.kind === 'import' },
  );
  if (!report.valid || report.planText === null) throw new Error('Dot plan tasks failed ProPR validation.');
  return { kind: 'plan', files, planText: report.planText, taskCount: report.taskCount };
}
