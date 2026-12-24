# Publishing the model catalog

ProPR can obtain model metadata independently of an app or Docker release. The
official model feed lives at `https://catalog.propr.dev/models/v1/`. There is no token in
ProPR installations and no instance credentials or user data in the feed.

The reviewed main-branch registry in `packages/shared/src/modelDefinitions.ts`
is the source of model IDs, labels, display names, token limits and known
minimum CLI versions. Set a minimum only when there is evidence of the lower
bound; the CLI version that first documented a model is not necessarily the
oldest that supports it. Keep legacy selectable models in the registry and
mark their lifecycle in `modelCatalogLifecycle.ts`. Retired compatibility-only
IDs are not advertised. The registry does not publish endpoints, command
templates, credentials, per-instance customizations, runtime defaults or images.
A new registry can move a canonical alias to a newer model without changing the
feed format. An installed ProPR continues to interpret its saved selectors and
worker capabilities using its own runtime; feed metadata never retargets them.
Keep the v1 wire validator independent of changing model and retirement tables.
Changes to the v1 provider set, field set or ID grammar require a new version.

## Build and inspect without deploying

From a clean checkout with Git history and the Node version from `.nvmrc`:

```sh
node --test test/modelCatalogPublication.test.mjs
node scripts/model-catalog/generate.mjs /tmp/propr-model-feed
cat /tmp/propr-model-feed/models/v1/manifest.json
```

The generator reads **commits**, not working-tree edits. It emits:

- `models/v1/catalog-<sha256>.json`: version 1 catalog, ordered per provider. The
  revision is the SHA-256 digest of exactly these UTF-8 bytes.
- `models/v1/manifest.json`: `schemaVersion`, `revision`, `changedAt` (UTC) and
  `previousRevisions` (up to 32 distinct preceding catalog digests, newest to
  oldest on first-parent main). No-op changes, duplicate digests and the
  current digest are excluded. This order does not rely on commit timestamps.
  An older installation outside this history, or a legacy manifest without
  history, cannot prove a different feed is newer than its bundled models and
  keeps its current catalog. No model selection or image changes on a check.
  The date is the first-parent main commit that introduced these exact catalog
  contents. Comments, CLI pins, redeploys and other unrelated changes don't
  advance it. The generator reconstructs the projection from the three local
  catalog modules in a credential-free job; keep these source modules pure.

## One-time hosting setup (operator only)

Publishing defaults to **off**. Building/testing the PR does not create a bucket,
change DNS, use a paid service or release any part of ProPR. To opt in:

1. Create a dedicated Cloudflare R2 bucket named `propr-model-catalog` and
   connect `catalog.propr.dev` as its custom domain. This bucket is dedicated
   to the public model feed. Do not mix it with private files or other sites.
   If another catalog is added later, route its prefix separately and give it
   its own bucket and publishing credentials; preserve the model URLs.
   Disable r2.dev public access. Don't configure a cache rule that overrides the
   manifest's `Cache-Control: no-store`. Keep immutable blobs at their stable URLs.
2. Create an R2 S3 API token with **Object Read & Write scoped to this bucket
   only**. Do not reuse a shared Cloudflare deploy key or grant DNS, Workers,
   Pages, other buckets or account administration. The publisher does not issue
   deletes, change locks/configuration, or overwrite existing catalog blobs.
3. In the integry/propr repository, create the **model-catalog-production**
   Actions environment, restrict deployments to the protected `main` branch
   (no tags), and configure any required environment review. Put
   `MODEL_CATALOG_R2_ACCESS_KEY_ID` and `MODEL_CATALOG_R2_SECRET_ACCESS_KEY`
   in **environment secrets only**. Set `MODEL_CATALOG_ACCOUNT_ID` as an
   environment variable. Finally set repository variable
   `MODEL_CATALOG_PUBLISH_ENABLED=true`. This workflow cannot create those settings.
4. Trigger **Model catalog** on **main** to initialize publishing, or wait for
   the next merged catalog change. A successful build alone doesn't mean the
   publish job ran. Verify the public manifest, download its corresponding blob,
   and compare the raw file's SHA-256 to the manifest revision before advertising
   the feed. Keep the bucket empty before first publication (no manual manifests).

Main uses git's full changed-file set, so a catalog edit in a large merge is
not lost to GitHub's native changed-file limit. Unrelated commits skip both
build and publication. Production publication is a separate job on a fresh runner. It checks the
trusted current main source again immediately before promotion. It writes the
immutable blob first, then uses a conditional write on the manifest so concurrent
or stale jobs cannot overwrite newer data. [R2 conditional
writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)
require an AWS CLI v2 supporting `s3api put-object --if-match/--if-none-match`.
Before reading each key, the publisher requests a single
[ListObjectsV2](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html)
page with the full object key as its prefix. Only an authenticated, complete
empty listing proves absence. This uses the same [bucket-scoped Object Read &
Write permission](https://developers.cloudflare.com/r2/api/tokens/); no
account-wide list or administration permission is needed. A missing object
after a positive listing, a partial listing, or a failed command stops the run.
For `AccessDenied`, `InvalidAccessKeyId`, or `SignatureDoesNotMatch`, check the
protected environment's account, scoped S3 credential pair and token expiry.
For `NoSuchBucket`, check that account's bucket name. The publisher logs fixed
diagnostic labels, not raw CLI errors or credentials. Do not copy secrets into
logs, grant broader access, or manually seed the pointer to bypass a failure.

A timeout or conflicting promotion is an error, not permission to force a write.
Dispatch again from current main after inspecting the run. To undo a mistaken
catalog change, submit a normal correcting/reverting PR; do not rewrite blobs.
Removing the opt-in variable stops future publications but leaves previously
published data available. No deploy changes an installed agent image or model
selection. This workflow does not release the app, website, Connect or Fly.
