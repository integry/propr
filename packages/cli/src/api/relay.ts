/**
 * GitHub token relay API (auth path 2).
 *
 * These call the vendor-run relay's enrollment endpoints (propr-routing's
 * /v1/relay-tokens routes), authenticated by the user's GitHub token (the same
 * token `propr login` stores). They are distinct from the ProPR backend API —
 * the relay is a separate service, and the daemon later uses the issued relay
 * token against /v1/installation-token.
 */

import { encodeId, requireNonBlankId } from "../utils/identifiers.js";

const FETCH_TIMEOUT_MS = 15_000;

export interface RelayClientOptions {
  /** Relay base URL, including the version prefix (e.g. https://relay.example/v1). */
  baseUrl: string;
  /** GitHub user token used to prove identity to the relay. */
  githubToken: string;
}

export interface EnrollRelayTokenResult {
  token: string;
  token_id: string;
  token_prefix: string;
  installation_id: number;
  label: string | null;
}

export interface RelayTokenSummary {
  token_id: string;
  token_prefix: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked: boolean;
}

export interface AuthorizedInstallation {
  installation_id: number;
  account_login: string;
  account_type: string;
}

export interface AuthenticatedUser {
  username: string;
  avatar_url: string | null;
  installations: AuthorizedInstallation[];
}

function baseUrl(options: RelayClientOptions): string {
  return options.baseUrl.replace(/\/+$/, "");
}

interface RelayRequestInit {
  notFoundMessage?: string;
  operation?: "discovery" | "enrollment" | "token-management";
}

export class RelayApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly operation: NonNullable<RelayRequestInit["operation"]>,
  ) {
    super(message);
    this.name = "RelayApiError";
  }
}

async function relayRequest<T>(
  options: RelayClientOptions,
  path: string,
  method: string,
  body?: unknown,
  init?: RelayRequestInit
): Promise<T> {
  let response: Response;
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.githubToken}`,
      accept: "application/json",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    response = await fetch(`${baseUrl(options)}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Cannot reach the relay at ${options.baseUrl}: ${(error as Error).message}`);
  }

  if (!response.ok) {
    let code = "";
    try {
      const parsed = (await response.json()) as { error?: { code?: string } };
      code = parsed?.error?.code ?? "";
    } catch {
      /* non-JSON error body */
    }
    if (response.status === 401) {
      throw new RelayApiError("The relay rejected your GitHub token. Run `propr login` to refresh it.", 401, code, init?.operation ?? "token-management");
    }
    if (response.status === 403) {
      const operation = init?.operation ?? "token-management";
      throw new RelayApiError(operation === "enrollment"
        ? "This GitHub identity can access the installation, but relay enrollment requires authorization from the installation owner."
        : operation === "discovery"
          ? "The relay did not authorize installation discovery for this GitHub identity."
          : "The relay did not authorize this token operation.", response.status, code, operation);
    }
    if (response.status === 404 && init?.notFoundMessage) {
      throw new Error(init.notFoundMessage);
    }
    throw new Error(`Relay request failed (HTTP ${response.status}${code ? ` ${code}` : ""}).`);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new Error("The relay returned a malformed JSON response.");
  }
}

/**
 * Identity probe: returns the GitHub user and the installations they may access
 * (the same `/v1/auth/me` route the dashboard boots from). Used by `propr relay`
 * to discover an installation id when none was passed explicitly. Note these are
 * access-scoped (ownership or team membership); minting a relay token is stricter
 * (owner-only), so a discovered installation may still 403 on enroll.
 */
export function fetchAuthenticatedUser(
  options: RelayClientOptions
): Promise<AuthenticatedUser> {
  return relayRequest<AuthenticatedUser>(options, "/auth/me", "GET", undefined, { operation: "discovery" });
}

export async function enrollRelayToken(
  options: RelayClientOptions,
  params: { installationId: string | number; label?: string | null }
): Promise<EnrollRelayTokenResult> {
  requireNonBlankId(String(params.installationId), "Installation ID");
  return relayRequest<EnrollRelayTokenResult>(options, "/relay-tokens", "POST", {
    installation_id: params.installationId,
    label: params.label ?? null,
  }, { operation: "enrollment" });
}

export async function listRelayTokens(
  options: RelayClientOptions,
  installationId: string | number
): Promise<{ tokens: RelayTokenSummary[] }> {
  const query = encodeId(String(installationId), "Installation ID");
  return relayRequest<{ tokens: RelayTokenSummary[] }>(
    options,
    `/relay-tokens?installation_id=${query}`,
    "GET"
  );
}

export async function revokeRelayToken(
  options: RelayClientOptions,
  params: { installationId: string | number; tokenId: string }
): Promise<{ status: string; token_id: string }> {
  requireNonBlankId(String(params.installationId), "Installation ID");
  requireNonBlankId(params.tokenId, "Token ID");
  return relayRequest<{ status: string; token_id: string }>(
    options,
    "/relay-tokens/revoke",
    "POST",
    { installation_id: params.installationId, token_id: params.tokenId },
    { notFoundMessage: "Relay token not found (already revoked or wrong token id)." }
  );
}
