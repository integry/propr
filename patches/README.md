The Agent Tank 0.10.0 patch includes the Antigravity isolation and Claude quota
fixes from `integry/agent-tank`, along with provider refresh throttling and
partial-render handling.

The Grok provider reads the selected account's `auth.json`. It queries the
Grok CLI billing proxy for an xAI login. For a unified `cursor::session` it
runs `grok usage --json --leader-socket <private-socket>` with a temporary
home, a copy of the login and an isolated runtime directory. The CLI also
serves as a fallback on HTTP 401 or 403 when a unified session is present.
Both paths report weekly or monthly percentages and any reported reset time.
The proxy can also supply a separate monthly budget and amount used, from
which the patch calculates a second percentage.

The patch applies to the pinned npm package during the agent image build. It is
included in both bundle content-hash lists, so changing it creates a new image
tag. Remove the patch and its build/hash references when upgrading to a release
that contains these fixes.
