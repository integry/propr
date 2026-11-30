/**
 * Browser sign-in for `propr deploy fly`.
 *
 * The API picks its browser sign-in at boot (resolveBrowserAuthMode in
 * packages/api/connectAuth.ts) and serves a UI nobody can sign in to when it
 * resolves to `disabled`. For the Machine env this deploy writes, the usable
 * outcomes are:
 *   - connect  the tunnel flags pin PROPR_WEB_AUTH_MODE=connect, and
 *              planFlyRelay guarantees the relay URL + token Connect redeems
 *              login codes with;
 *   - github   a GitHub OAuth client (GH_OAUTH_CLIENT_ID + _SECRET) in the
 *              stack .env, called back at <public URL>/api/auth/github/callback;
 *   - device   relay-only: the relay token (existing or enrolled by this run)
 *              signs browsers in with GitHub's device flow and the shared
 *              App's public client ID, so no OAuth App and no callback URL
 *              are needed. A non-hosted relay also needs
 *              PROPR_GH_DEVICE_CLIENT_ID (its own App's client ID). Device
 *              sign-in checks the user against GH_INSTALLATION_ID, so it is
 *              refused while that ID is an own App's installation rather
 *              than the relay App's;
 *   - demo     PROPR_DEMO_MODE, where the read-only UI needs no sign-in.
 * Anything else is refused before provisioning.
 */

import { DEFAULT_PROPR_GH_RELAY_URL, canonicalProprHttpUrlOrigin, parseTruthyEnvValue } from "@propr/shared";
import { buildAppEnv, FLY_HOSTED_RELAY_URL_SECRET, FLY_TUNNEL_TOKEN_SECRET, flyPublicUrl, flyRelayUrlSecretName, type FlyDeployPlan } from "./flyMachineConfig.js";
import { hasFlyRelay } from "./flyRelay.js";

export type FlyBrowserAuth = "connect" | "github" | "device" | "demo";

/** What the relay plan leaves on the Machine, as planFlyRelay decided it. */
export interface FlyRelayOutcome {
  kind: "none" | "fill-url" | "enroll";
  baseUrl?: string;
  /** The own GitHub App keeps API auth, and GH_INSTALLATION_ID stays its installation. */
  keepOwnApp?: boolean;
}

/** Same placeholder rules as the API's isConfiguredValue (packages/api/connectAuth.ts). */
function isConfiguredValue(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized && !normalized.startsWith("your_") && normalized !== "changeme");
}

/** The callback the API sends GitHub, as the Machine env sets it. */
export function flyOAuthCallbackUrl(plan: FlyDeployPlan): string {
  return buildAppEnv(plan).GH_OAUTH_CALLBACK_URL;
}

function hasOAuthClient(secrets: Readonly<Record<string, string>>): boolean {
  return isConfiguredValue(secrets.GH_OAUTH_CLIENT_ID) && isConfiguredValue(secrets.GH_OAUTH_CLIENT_SECRET);
}

/**
 * Whether sign-in falls through to device flow if a relay token is there:
 * no demo, no tunnel and no OAuth client. planFlyRelay pins the relay URL
 * for it, because the API reads PROPR_GH_RELAY_URL without a default.
 */
export function flyWantsDeviceSignIn(plan: FlyDeployPlan, secrets: Readonly<Record<string, string>>): boolean {
  return !parseTruthyEnvValue(secrets.PROPR_DEMO_MODE) && !plan.tunnel && !hasOAuthClient(secrets);
}

/** Same normalization as the API's hosted-relay check (origin + path, no trailing slash). */
function normalizedRelayUrl(value: string): string | undefined {
  try {
    const raw = value.trim();
    const url = new URL(raw);
    if (canonicalProprHttpUrlOrigin(raw) !== url.origin) return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}

/**
 * Decide how browsers sign in to the deployed control plane, or fail when they
 * could not. Runs before enrollment or provisioning (and on --dry-run).
 * `secrets` are the ones this run uploads: Fly secret
 * values cannot be read back, so a client left on the app by an earlier
 * deploy is not evidence, and the stack .env has to carry it. `relay` is the
 * relay plan: an enrollment this run makes counts as a relay token. Fly's
 * secret names establish presence. The deploy-owned hosted URL secret also
 * identifies the retained URL when there is no operator-managed URL.
 */
export function planFlyBrowserAuth(
  plan: FlyDeployPlan,
  secrets: Readonly<Record<string, string>>,
  relay: FlyRelayOutcome = { kind: "none" },
  existingSecretNames?: ReadonlySet<string>,
): FlyBrowserAuth {
  if (parseTruthyEnvValue(secrets.PROPR_DEMO_MODE)) return "demo";
  if (plan.tunnel) return "connect";
  if (hasOAuthClient(secrets)) return "github";
  // Values uploaded by this run overwrite the retained credentials, even if blank.
  const token = secrets.PROPR_GH_RELAY_TOKEN;
  const relayToken = relay.kind === "enroll" || (token === undefined ? hasFlyRelay(existingSecretNames) : Boolean(token.trim()));
  const retainedUrlSecret = flyRelayUrlSecretName(existingSecretNames);
  const suppliedUrl = relay.baseUrl ?? secrets.PROPR_GH_RELAY_URL?.trim();
  const retainedHostedUrl = suppliedUrl === undefined && retainedUrlSecret === FLY_HOSTED_RELAY_URL_SECRET;
  const relayUrl = suppliedUrl ?? (retainedHostedUrl ? DEFAULT_PROPR_GH_RELAY_URL : undefined);
  const hasRelayUrl = relayUrl === undefined ? retainedUrlSecret !== undefined : Boolean(relayUrl);
  const knownHostedRelay = relayUrl !== undefined && normalizedRelayUrl(relayUrl) === normalizedRelayUrl(DEFAULT_PROPR_GH_RELAY_URL);
  if (relayToken) validateDeviceInstallation(plan, secrets, relay, existingSecretNames);
  let relayHint: string;
  if (relayToken && hasRelayUrl) {
    if (knownHostedRelay || isConfiguredValue(secrets.PROPR_GH_DEVICE_CLIENT_ID)) return "device";
    // Earlier deploys stored the hosted URL under the runtime name. Reuse a
    // complete legacy enrollment when this run carries its credentials forward.
    // A retained tunnel token or a shadowed hosted URL calls for verification.
    if (relayUrl === undefined && token === undefined && existingSecretNames
      && existingSecretNames.has("GH_AUTH_MODE") && existingSecretNames.has("GH_INSTALLATION_ID")
      && !existingSecretNames.has(FLY_TUNNEL_TOKEN_SECRET) && !existingSecretNames.has(FLY_HOSTED_RELAY_URL_SECRET)
      && secrets.GH_AUTH_MODE === undefined && secrets.GH_INSTALLATION_ID === undefined) {
      return "device";
    }
    relayHint = relayUrl
      ? "For this relay, set PROPR_GH_DEVICE_CLIENT_ID (the client ID of its GitHub App, with Device Flow enabled) in the stack .env. "
      : `The deploy cannot verify the relay URL stored on Fly. If the token belongs to the hosted ProPR relay, set PROPR_GH_RELAY_URL=${DEFAULT_PROPR_GH_RELAY_URL} in the stack .env. For a custom relay, set PROPR_GH_DEVICE_CLIENT_ID (the client ID of its GitHub App, with Device Flow enabled) in the stack .env. `;
  } else {
    relayHint = "Run `propr login` so the deploy enrolls a relay token, or add PROPR_GH_RELAY_TOKEN (`propr relay enroll`) and its relay URL to the stack .env. ";
  }
  throw new Error(
    `${flyPublicUrl(plan.app)} would serve a UI nobody can sign in to: the stack has no GitHub OAuth client (GH_OAUTH_CLIENT_ID and GH_OAUTH_CLIENT_SECRET) and cannot use device sign-in. `
      + relayHint
      + "You can also pass --tunnel-token and --tunnel-url from ProPR Connect to sign in through https://app.propr.dev, "
      + `or add the client id and secret of a GitHub App or OAuth App whose callback URL is ${flyOAuthCallbackUrl(plan)} to the stack .env.`,
  );
}

function validateDeviceInstallation(
  plan: FlyDeployPlan,
  secrets: Readonly<Record<string, string>>,
  relay: FlyRelayOutcome,
  existingSecretNames?: ReadonlySet<string>,
): void {
  // A successful relay enrollment that takes over API auth writes both the
  // relay mode and its installation ID, even over explicitly supplied values.
  if (relay.kind === "enroll" && !relay.keepOwnApp) return;

  const authMode = secrets.GH_AUTH_MODE?.trim().toLowerCase();
  const appId = secrets.GH_APP_ID?.trim();
  const installationId = secrets.GH_INSTALLATION_ID?.trim();
  if (relay.kind === "enroll" || (appId && installationId && authMode !== "relay")) {
    throw new Error(
      `${flyPublicUrl(plan.app)} would serve a UI nobody can sign in to: browsers would sign in with GitHub device flow through the relay's GitHub App, but GH_INSTALLATION_ID (${installationId}) is the installation of your own GitHub App (GH_APP_ID), so every user would be refused as having no access to the relay App's installation. `
        + "Pass --relay to hand GitHub API calls to the relay App (the deploy enrolls a relay token and writes that App's installation id), "
        + "pass --tunnel-token and --tunnel-url from ProPR Connect to sign in through https://app.propr.dev, "
        + `or add your own App's client id and secret (GH_OAUTH_CLIENT_ID and GH_OAUTH_CLIENT_SECRET, callback URL ${flyOAuthCallbackUrl(plan)}) to the stack .env.`,
    );
  }

  // The URL establishes the relay endpoint. Installation ownership needs its
  // own evidence when App settings can carry over from an earlier deploy.
  const mayHoldOwnAppInstallation = (appId || existingSecretNames?.has("GH_APP_ID"))
    && (installationId || existingSecretNames?.has("GH_INSTALLATION_ID"));
  if (authMode === "app" || (mayHoldOwnAppInstallation && !(authMode === "relay" && installationId))) {
    const reason = authMode === "app"
      ? "GH_AUTH_MODE=app disables GitHub device sign-in."
      : "GH_INSTALLATION_ID may belong to your own GitHub App.";
    throw new Error(
      `${flyPublicUrl(plan.app)} would serve a UI nobody can sign in to: ${reason} `
        + "Pass --relay to enroll a relay token and write its installation ID, or set GH_AUTH_MODE=relay and GH_INSTALLATION_ID to the relay App's installation in the stack .env. You can also use GitHub OAuth or ProPR Connect for browser sign-in.",
    );
  }
}

/** One summary line naming how browsers sign in. */
export function describeFlyBrowserAuth(plan: FlyDeployPlan, auth: FlyBrowserAuth): string {
  if (auth === "connect") return "ProPR Connect at https://app.propr.dev";
  if (auth === "demo") return "none needed (PROPR_DEMO_MODE, read-only)";
  if (auth === "device") return `GitHub device sign-in at ${flyPublicUrl(plan.app)} (relay App, no OAuth App needed)`;
  return `GitHub OAuth (callback ${flyOAuthCallbackUrl(plan)})`;
}
