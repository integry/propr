The Agent Tank 0.10.0 patch includes the Antigravity isolation and Claude quota
fixes from `integry/agent-tank`, along with provider refresh throttling and
partial-render handling.

The Grok provider reads the selected account's `auth.json` and requests its
credits from the Grok CLI billing proxy. It reports the current weekly or
monthly percentage. When the response includes a separate monthly budget and
amount used, it also reports that window.

The patch applies to the pinned npm package during the agent image build. It is
included in both bundle content-hash lists, so changing it creates a new image
tag. Remove the patch and its build/hash references when upgrading to a release
that contains these fixes.
