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
