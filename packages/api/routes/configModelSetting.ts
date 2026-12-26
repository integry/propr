import { validatePrReviewModelValue } from '@propr/core';

export type ModelSetting = 'pr_review_model' | 'pr_review_context_model' | 'ultrafix_review_models' | 'ultrafix_escalation_models';
export type ReadStoredModelSetting = (key: ModelSetting) => Promise<{
  value: unknown;
  explicitListEdit: boolean;
}>;
type ModelSettingResult = { error: string } | { unchanged: true } | { value: string | string[] };

function modelEntries(key: ModelSetting, raw: unknown, list: boolean): string[] | { error: string } {
  if (list) {
    if (!Array.isArray(raw) || !raw.every((entry): entry is string => typeof entry === 'string' && !!entry.trim())) {
      return { error: `${key} must be an ordered array of nonempty model names` };
    }
    return raw;
  }

  if (typeof raw !== 'string') return { error: `${key} must be a string` };
  if (raw && !raw.trim()) return { error: `${key} must not be whitespace-only; use an empty string to clear` };
  return [raw];
}

function retainedListEdit(key: ModelSetting, entries: string[], stored: unknown, explicit: boolean): ModelSettingResult {
  const values = new Set(entries.map(v => v.trim()));
  if (Array.isArray(stored)) {
    if (stored.length === entries.length && entries.every((v, i) => v === stored[i])) return { unchanged: true };
    // A legacy full-form echo cannot distinguish editing this ladder from
    // rolling a concurrent edit back. A targeted repair can delete/replace
    // entries but cannot grow the list or merely reorder unavailable choices.
    if (explicit && (entries.length < stored.length ||
      (entries.length === stored.length && stored.some(v => !values.has(v))))) return { value: [...values] };
  }
  return { error: `${key} changed or contains unavailable models; reload and remove or replace unavailable selections` };
}

/**
 * Only catalog availability can change without an edit. A full-form client may
 * echo an existing retired selection, but may never introduce one. Validate
 * every entry, including syntax and agent identity. Compare against fresh
 * storage under the settings writer lock, never against a client-supplied base.
 */
export async function validateModelSetting(
  key: ModelSetting, raw: unknown, readStored?: ReadStoredModelSetting,
): Promise<ModelSettingResult> {
  const list = key === 'ultrafix_review_models' || key === 'ultrafix_escalation_models';
  const entries = modelEntries(key, raw, list);
  if (!Array.isArray(entries)) return entries;
  let snapshot: Awaited<ReturnType<ReadStoredModelSetting>> | undefined, previousIndex = -1;
  for (const entry of entries) {
    const validation = await validatePrReviewModelValue(entry.trim());
    if (validation.valid) continue;
    const error = (validation.error ?? 'Invalid pr_review_model').replaceAll('pr_review_model', key);
    if (!validation.unavailableModel || !readStored) return { error };
    snapshot ??= await readStored(key);
    const stored = snapshot.value;
    if (!list) return stored === entry ? { unchanged: true } : { error };
    if (!Array.isArray(stored) || entry !== entry.trim()) return { error };
    // A user can repair/remove one stale item without first repairing all
    // others. Retained unavailable entries cannot be added, copied or reordered.
    previousIndex = stored.indexOf(entry, previousIndex + 1);
    if (previousIndex === -1) return { error };
  }

  if (snapshot) return retainedListEdit(key, entries, snapshot.value, snapshot.explicitListEdit);
  return { value: list ? [...new Set(entries.map(v => v.trim()))] : entries[0].trim() };
}
