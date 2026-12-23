# Disposable runner lifecycle workload

This fixture is an intentionally small process for staging runner
acceptance, not a coding agent, a fake provider CLI, or a substitute for
GitHub intake. It makes no network calls, reads no prompts or files, and
needs no model, GitHub, or provider credentials. It accepts two explicit
modes: `complete` (prints the run-bound marker and exits 0) and `hold`
(prints its start marker, awaits runner termination, and fails if left
running for eight minutes). A missing or malformed scope exits 64.
A marker is process evidence only, not a GitHub task result.

## Verify the executable offline

From the repository root, on unprivileged Linux:

```bash
node --test test/fixtures/runner-staging-agent/verify.mjs
# With the repository's existing dependencies and workspace build prepared:
node_modules/.bin/tsx --test test/fixtures/runner-staging-agent/verify-protocol.ts
```

The second check uses the real ProPR runner protocol and direct process
backend through an in-process channel. It verifies start, observed output,
completion/held state, and removal. It does **not** start Docker, talk to
GitHub, exercise dial-out or prove that staging works.

## Build and connect the fixture later

Only use a dedicated disposable staging Docker daemon. Supply a locally
available, reviewed `sha256:<64 hex>` digest of the official
`node:22-bookworm-slim` Linux/amd64 image, the same base family as the
existing runner Docker E2E suite. The Dockerfile has no default digest,
installs nothing, and runs unprivileged. There is deliberately no image
publication workflow.

```bash
docker build --pull=false --network=none --platform=linux/amd64 \
  --build-arg NODE_SLIM_DIGEST="$REVIEWED_NODE_SLIM_DIGEST" \
  --tag propr-staging-runner-fixture:local test/fixtures/runner-staging-agent
```

The base must already be on the daemon: `--network=none` applies to build
steps, not registry resolution. For explicit local admission to the
fixture, use these three environment variables (never use inherited
credentials):

- `PROPR_STAGING_FIXTURE_ENABLE=1`
- `PROPR_STAGING_FIXTURE_REPO=integry/propr-test`
- `PROPR_STAGING_FIXTURE_RUN=runner-e2e-<32 lowercase hexadecimal characters>`

A later runner-protocol test uses a verified **fixture image digest**
(not the base digest), entrypoint `/usr/local/bin/node`, and arguments
`/opt/propr-runner-staging/fixture.mjs` followed by the fixed mode. Scope the
run to a read-only root filesystem, no network, no workspace or mounts,
no environment files, no stdin and no added capability. The base's
`true` is the runner's standard image probe. Image probing, pull and real
Docker execution of this fixture remain to be verified on isolated hosts.

The environment checks are not an authentication or isolation boundary:
the staging controller must independently validate the instance, runner
and owned GitHub issue. Do not select this image as a default runner image
or substitute it for an existing provider alias. Stock issue intake still
uses the provider-backed agent registry and readiness checks (including
instance image readiness); Synthetic Pools route to real accounts, and an
OpenCode credential-free model is still a real service. To use the fixture
behind real intake, implement or supply an explicitly isolated
staging-only launcher/adapter that emits this no-credential run spec and
correlates it with the original GitHub task. That work and the controller
are not supplied here. No staging workflow is enabled by this fixture.
