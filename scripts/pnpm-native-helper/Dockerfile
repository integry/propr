# Local-only immutable cached Node 22 amd64 base image config ID.
# Associated official repo digest verified by the opt-in build runner:
# node@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392
FROM sha256:d0a16be756b6ec6658aecb8b7bcf87fa6c7d0d7fcc6ca53ad14bb49a4c90bdd7
COPY pnpm.tgz /opt/propr/pnpm-replay/pnpm.tgz
COPY replay.cjs /opt/propr/pnpm-replay/bin/replay
# Exact pre-acquired trusted tool bytes verified again in the isolated build
# before extraction. No npm install, repo scripts, repo checkout, credentials,
# external package registry, or other downloaded tooling.
RUN /usr/local/bin/node -e 'const fs=require("node:fs"),c=require("node:crypto");const b=fs.readFileSync("/opt/propr/pnpm-replay/pnpm.tgz");if(b.length!==4591911||c.createHash("sha512").update(b).digest("base64")!=="8N2oWA8O6UgcXHmh2Se5Fk8sR46QmSrSaLuyRlpzaYQ5HWMz0sMnkTV4soBK8zR0ylVLopwEqLEwYKcXZ1rjrA==")process.exit(1)' \
    && mkdir /opt/propr/pnpm-replay/pnpm \
    && tar -xzf /opt/propr/pnpm-replay/pnpm.tgz --strip-components=1 --no-same-owner --no-same-permissions -C /opt/propr/pnpm-replay/pnpm \
    && chmod -R a-w /opt/propr/pnpm-replay/pnpm /opt/propr/pnpm-replay/bin \
    && chmod a+x /opt/propr/pnpm-replay/bin/replay \
    && rm /opt/propr/pnpm-replay/pnpm.tgz
USER 1000:1000
ENTRYPOINT ["/opt/propr/pnpm-replay/bin/replay"]
