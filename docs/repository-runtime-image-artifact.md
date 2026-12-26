# Accepting an independently attested repository runtime image (prerequisite only)

This API records trust in an immutable **output** after the separate source-only review in [Reviewing a repository runtime image recipe](repository-runtime-image-source.md). It neither builds, enables, installs, pulls, checks runner availability, nor executes images. There is deliberately no runtime consumer of this ledger.

## Trust boundary

The feature refuses every acceptance unless the installation operator provisions an out-of-band trusted controller's **Ed25519 public key** and fixed trust policy via the server environment variable `PROPR_REPOSITORY_IMAGE_ARTIFACT_TRUST` (strict JSON):

- `publicKey`: the trusted controller's single canonical SPKI Ed25519 public PEM block (LF line endings; no private or extra blocks). The signing key must stay in the separately trusted controller, inaccessible to build workers, repository code, ProPR task containers, the browser, and ordinary credentials.
- `instanceScope`: a random unique UUID for this installation/controller trust epoch. Never reuse this scope across installations, or after a restored/cloned database or controller compromise.
- `runner`: `docker` (built-in local Docker only is the intended future placement).
- `platform`: `linux/amd64` or `linux/arm64`.
- `baseManifestDigest` and `baseImageId`: exact sha256 OCI manifest and config digests of the **effective** trusted base, including any instance runtime-package layers; not a tag.
- `builderPolicyDigest`: the exact approved isolated-builder policy digest.

There is no controller or isolated build service shipped by this stage. Do not generate a signing key inside ProPR or sign an arbitrary recipe yourself as a workaround. A real verification controller must independently check the isolated build and output, pin its policy, and produce the signed receipt only after exact provenance and artifact inspection. Invalid, missing, or changed configuration fails closed. Production launch will also have to verify the **actual current** effective base and placement against these pins.

## Accept and revoke

The authenticated browser must be a durable installation administrator; the exact frontend Origin, fresh immutable repository read authorization and local enabled-monitor configuration are checked again on acceptance.

1. Approve the exact source first. A trusted controller receipt must bind that generation and its stored approved commit/tree/blob, source SHA-256, source key and repository/installation IDs, and the current artifact decision generation (0 initially). The only supported context policy is `dockerfile-only`: exactly the reviewed file bytes, with context digest equal to source digest. No clone context, supplemental files, secondary unpinned bases, inherited credentials or builder entitlements are authorized.
2. Review the controller receipt and the selected output manifest and config digests independently. Submit JSON `POST /api/agent-runtime/repository-image-sources/:id/artifact-decision`: `action: "accept"`, `expectedGeneration`, `outputManifestDigest`, `outputImageId`, `receipt` and `proof` as specified in the generated API schema. The two explicitly selected digests must match the signed receipt. If the monitored entry has any [controller handoff history](repository-runtime-image-controller.md), add the exact completed build's `buildId`; only the identical stored signed receipt of the newest request is admissible. A newer queued, failed, cancelled or expired request still supersedes every older receipt. There is no out-of-band fallback after handoff enrollment. The Ed25519 signature uses the UTF-8 compact JSON array specified by `canonicalReceipt` (domain and field order are fixed). `proof.base` and `proof.output` supply canonical Base64 of the exact single-platform OCI/Docker v2 manifest and config bytes, at most 128 KiB each. SHA-256, manifest-to-config link, descriptor size, supported platform and layer descriptor/rootfs metadata are independently verified, including equal descriptor and diff-ID digests for uncompressed tar layers. Config and layer descriptor URLs are refused. Compressed-layer diff-ID verification requires their contents and is not performed here. These supplied bytes are not retained, executed, or returned. Layer payload bytes are not fetched or checked, so this is not proof of runnable image presence.
3. Read the historical artifact generation through `GET /api/agent-runtime/repository-image-sources/:id/artifact-decision`. Every response explicitly says `authorizesBuildOrLaunch: false`. Historical acceptance is not a current readiness or activation signal.
4. Revoke through the same POST route using `{"action":"revoke","expectedGeneration":1}` with the actual current generation. Offline revocation works even after repository removal or controller loss. It invalidates receipts signed for the old artifact generation; a new acceptance requires a new signed receipt and explicit admin action. A newer source generation also invalidates prior receipts. The append-only artifact ledger preserves the signature, exact provenance, key fingerprint, actor and decision.

Rollback refuses a populated artifact ledger. Rotate the trust epoch after snapshot restore before resuming any future builder/runtime.

Remaining work includes a genuinely isolated controller/builder, immutable output publication, current signed output approval verification against live runtime placement and exact local artifact, safety restrictions, and generation-fenced atomic launch checks before any credential staging. This prerequisite must not be used by itself to start a privileged runtime.
