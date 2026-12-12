/**
 * Class tokens shared by every Settings view.
 *
 * Settings use one layout only: a Utility Header divides each section, and each
 * control is a single-column form group — label on top, control below, helper
 * text last — held to a readable measure instead of stretching across the
 * canvas. Import these instead of re-typing the classes so the grid stays
 * strict as sections are added.
 */

/** Utility Header text: the uppercase label that titles a settings section. */
export const SETTINGS_SECTION_TITLE = 'text-xs font-semibold uppercase tracking-wide text-slate-600';

/** The 1px divider under a Utility Header. */
export const SETTINGS_SECTION_DIVIDER = 'border-b border-hairline pb-2';

/** Vertical rhythm and reading measure of a single setting row. */
export const SETTINGS_FIELD = 'mb-6 min-w-0 max-w-2xl';

/** Label sitting above its control. */
export const SETTINGS_LABEL = 'block text-sm font-medium text-ink';

/** Helper text sitting below its control. */
export const SETTINGS_HELPER = 'mt-1.5 text-[13px] leading-5 text-muted [overflow-wrap:anywhere]';

/** Text inputs, selects, and textareas: full width of the row container. */
export const SETTINGS_CONTROL = 'ledger-control block min-h-9 w-full min-w-0 px-3 py-1.5 text-sm disabled:cursor-not-allowed touch:min-h-11';

/** Checkbox sitting at the left of a toggle row, aligned to the label's cap height. */
export const SETTINGS_CHECKBOX = 'mt-0.5 h-4 w-4 flex-shrink-0 rounded border-slate-300 accent-teal-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:cursor-not-allowed';

/**
 * The width every Settings band shares: page header, rail with its reading
 * pane and inspector, and the save status bar. It widens on 2xl screens so the
 * inspector column fills the space that would otherwise sit empty.
 */
export const SETTINGS_CONTAINER = 'mx-auto w-full max-w-5xl px-4 2xl:max-w-7xl';

/**
 * A settings block inside a category: helper text stays with the controls it
 * belongs to, and a rule closes the block before the next one starts. The
 * last block in a category goes without it. The final field's own bottom
 * margin is dropped so the rule sits as close to the helper text above it as
 * to the header below it.
 */
export const SETTINGS_BLOCK = 'mb-8 border-b border-slate-100 pb-8 [&>fieldset>section>:last-child]:mb-0';
