# Local-only immutable cached official Node amd64 base (runner also verifies
# node@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392).
FROM sha256:d0a16be756b6ec6658aecb8b7bcf87fa6c7d0d7fcc6ca53ad14bb49a4c90bdd7
COPY import-seed.cjs /opt/propr/pnpm-seed-import/bin/import-seed
RUN chmod 0555 /opt/propr/pnpm-seed-import/bin/import-seed \
    && mkdir -p /opt/propr/dependency-cache-builder /opt/propr/dependency-cache-seed
# Root inside only the capless readonly importer, for the empty Docker-owned
# volume's root-owned mount. No repo code, package manager or external I/O.
USER 0:0
ENTRYPOINT ["/opt/propr/pnpm-seed-import/bin/import-seed"]
