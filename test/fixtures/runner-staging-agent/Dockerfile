# The existing Runner End-to-End test uses the same official image family.
# There is intentionally no default: the fixture builder must pass a vetted
# linux/amd64 immutable digest from the node:22-bookworm-slim base.
ARG NODE_SLIM_DIGEST
FROM docker.io/library/node@${NODE_SLIM_DIGEST}
LABEL dev.propr.fixture="runner-staging-agent-v1"
COPY fixture.mjs /opt/propr-runner-staging/fixture.mjs
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/node", "/opt/propr-runner-staging/fixture.mjs"]
