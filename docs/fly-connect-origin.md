# Fly Connect origin proof (dormant)

The exact `/.well-known/propr-instance` route is reserved on the API. By default
it returns 404. This change does not switch on sign-in, contact Fly or Connect,
register an origin, or change checkout or stock.

For an approved disposable test with the matching Connect registry, the
operator must configure `PROPR_FLY_CONNECT_ORIGIN_PROOF=enabled`, a bare
canonical `API_PUBLIC_URL=https://<app>.fly.dev` and that instance's
`PROPR_GH_RELAY_TOKEN`. The no-cookie GET takes one canonical 32-byte base64url
nonce. It returns a non-cacheable JSON proof bound to the configured origin
and current relay token, never to the request's Host or proxy headers. Connect
checks the proof against a fresh challenge. No token is sent to the instance
by the verifier. Revoking a registration and verifying ownership are Connect
operations; replacing a token requires proving its new binding. No grants or
credentials from a previous registration should be carried across.

A successful challenge is evidence of origin possession only, not a browser
login, owner consent, enrollment, or authorization to activate Hosted Lite.

## Registered instance sign-in

A verified registration can select the hosted sign-in path with a second
opt-in, `PROPR_FLY_CONNECT_SIGN_IN=enabled`, and its returned UUID in
`PROPR_FLY_CONNECT_REGISTRATION`. The current relay token and installation must
belong to it. Account/operator-managed relay URLs, loose cookie domains and
mismatched frontend/callback URLs are not selected automatically. An explicit
browser auth setting still takes precedence, including device mode in legacy
wizard configurations. No environment defaults or deploy templates enable it.

The browser is sent the non-secret registration ID and session-backed state,
not the relay token. Connect checks live origin ownership and consent before
redirecting back; core accepts only the matching type of one-use code and
redeems it server-to-server. A removed registration, changed token, denied
consent or disabled gate requires a fresh sign-in; there is no fallback to
another registration. Registering and replacing credentials are explicit
operations rather than side effects of someone visiting the sign-in page.

## Owner enrollment in the Fly dashboard wizard

The first-run wizard can offer hosted enrollment when the proof and enrollment
gates (`PROPR_FLY_CONNECT_ENROLLMENT=enabled`) are enabled for the official
hosted relay and a canonical Fly origin. Claim the instance with its setup code
first. Keep the instance’s pairing page open while opening Connect in a separate
tab. The GitHub installation owner should approve only if both pages show the
same six-digit pairing code and the exact Fly address they started from.
The browser returns an opaque code and local state, not a token. Only the
claimant's session can exchange it with the in-memory PKCE verifier. Restarting
or starting another attempt invalidates the previously issued local state.

A provisional token exists only in memory to answer the challenge during
activation. The wizard persists the token and registration only after an exact
verified response; it does not automatically retry uncertain activation. If the
response or local write was lost, inspect the installation in Connect and revoke
the new relay before restarting. Registration alone does not grant dashboard
admin. With the sign-in gate on, sign in on Connect, then separately confirm
the initial administrator. Device sign-in remains available. After verified activation the wizard lists repositories for explicit selection.
If listing is unavailable, add them on the Repositories page after setup;
owner enrollment never opts repositories in automatically. Existing device, pasted-token and own-App setup are unchanged.

**Offline Chrome retry check:** With development dependencies, OpenSSL and Playwright's
Chromium (or `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` pointing to Chrome), run
`node --import tsx scripts/test-fly-connect-retry-browser.mjs`. Chrome follows the
real same-origin retry and 303 to the claimed instance’s pairing page on a local
HTTPS fixture. The check covers a long hostname at 320px, a stable code and
consent link after refresh, and a separate consent tab with no referrer or
opener. Connect is a local response stub; neither Connect nor Fly is contacted.

## Setup code issued by ProPR hosting

On Hosted Lite the Machine runs in ProPR's Fly org, so its owner cannot read
the logs where the setup code is normally printed. ProPR hosting generates the
code instead, shows it only to the account that ordered the instance, and starts
the Machine with `PROPR_FLY_SETUP_CODE_SHA256`: the SHA-256 of the code as
64 lowercase hex. The code is 12 characters of the setup code alphabet
(`0-9` and `A-Z` without `I`, `L`, `O` and `U`), hashed exactly as issued.

With the digest set, no code is generated or printed, the same code works across
restarts until it is claimed, and the wizard pages point to the ProPR account
instead of the logs. A value that is set but malformed stops the boot rather than
falling back to a printed code. The claim itself is unchanged: one browser, a
claim cookie, and the wizard never runs again once setup is complete.
