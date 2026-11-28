/**
 * A refused Pi credential store. When the image's credential helper refuses
 * to import auth.json (scripts/pi-credentials.py, `import`), it ends its
 * warning with `PROPR_PI_AUTH_STORE_REFUSED=<code>` on stderr. Pi then runs
 * without the stored logins, so `pi auth check` alone would call a damaged
 * store "not configured"; credential checks use this to say what is wrong.
 */
export type PiAuthStoreRefusal = 'oversized' | 'invalid' | 'not_regular' | 'unreadable';

const REFUSAL_LINE = /^PROPR_PI_AUTH_STORE_REFUSED=(oversized|invalid|not_regular|unreadable)\s*$/m;

const REFUSAL_TEXT: Record<PiAuthStoreRefusal, string> = {
  oversized: 'is larger than 1 MiB',
  invalid: 'is not a valid JSON object',
  not_regular: 'is a symlink or not a regular file',
  unreadable: 'could not be read',
};

/** The refusal recorded in a Pi container's stderr, if its auth.json was refused. */
export function parsePiAuthStoreRefusal(stderr: string): PiAuthStoreRefusal | undefined {
  return REFUSAL_LINE.exec(stderr)?.[1] as PiAuthStoreRefusal | undefined;
}

/** The reason code a credential check reports for a refused store. */
export function piAuthStoreRefusalReason(refusal: PiAuthStoreRefusal): string {
  return `auth_store_${refusal}`;
}

/** An actionable description of a refused store for `provider`. */
export function describePiAuthStoreRefusal(refusal: PiAuthStoreRefusal, provider: string): string {
  return `Pi's credential store was not used: its auth.json ${REFUSAL_TEXT[refusal]}, so ProPR did not import it and Pi has no ${provider} login. `
    + `Replace or repair auth.json (sign in to ${provider} again with \`pi auth login ${provider}\`, and remove unused provider entries to keep it under 1 MiB), `
    + `or set the provider's API key in the agent's environment variables.`;
}
