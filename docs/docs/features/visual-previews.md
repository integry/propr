---
sidebar_label: "Visual Previews"
title: "Add visual preview evidence to pull requests"
description: "Enable repository previews so agent changes can include focused screenshots or videos in PRs and follow-up comments."
---

# Visual Previews

Visual previews let a ProPR implementation show its user-visible result directly in the generated pull request. The same policy applies to later follow-up commits, whose completion comments can include fresh media focused on that follow-up.

The feature is opt-in per repository. Existing repository configurations remain disabled after an upgrade.

GitHub attachment uploads require a GitHub OAuth App token (`gho_`) or personal
access token. GitHub's uploader rejects both GitHub App user (`ghu_`) and
installation (`ghs_`) tokens even though those tokens work for normal GitHub API
operations. When an instance administrator's Web UI login is backed by a GitHub
OAuth App, ProPR automatically stores its compatible credential, encrypted in
the shared database. Open **Settings → Visual preview uploads** to see which
account is connected or explicitly replace it with the current administrator
login. Normal GitHub API, commit, and pull-request operations continue to use
the GitHub App installation token.

When normal Web UI login uses a GitHub App, an administrator can instead paste
a personal access token in **Settings → Visual preview uploads**. ProPR validates
the token with GitHub and encrypts it before storing it. No CLI, callback URL, or
service restart is required. For a fine-grained token, choose the organization or
user that owns the repositories as the resource owner, include every
preview-enabled repository, and grant the repository permission **Pull requests:
Read and write**. GitHub adds read-only metadata access automatically; no other
repository permission is required. The token owner must have push access to the
repositories and must complete any organization approval or SAML SSO authorization.
Fine-grained tokens can target only one resource owner. If the repositories span
multiple owners, use a classic PAT with `repo`, or `public_repo` if every repository
is public. Settings links to GitHub's token form with the fine-grained permission
preselected.

Expiring OAuth credentials are refreshed on API startup and every 30 minutes
while the stack is running. Each successful refresh rotates the access and
refresh tokens, so an administrator does not need to sign in every six months
while the stack can keep refreshing them. A revoked grant, an expired unused
refresh token, or a changed encryption secret requires a fresh administrator
login. Personal access tokens are not refreshable OAuth grants; replace a
revoked or expired PAT in **Settings → Visual preview uploads**. As an advanced
server-managed alternative, configure `GITHUB_VISUAL_PREVIEW_TOKEN` with an
OAuth App token, classic PAT, or fine-grained PAT belonging to a user with write
access to every preview-enabled repository.

`propr setup` also reuses an upload-compatible token from an existing `gh` CLI
session when no working preview credential is already configured. GitHub CLI
does not expose a refresh token to ProPR, so an expired or revoked imported token
must be replaced in Settings or re-imported by running setup again.

## Configure A Repository

On **Repositories**, open the repository settings and turn on **Visual previews**. Choose **Images**, **Videos**, or both, then optionally add capture instructions such as:

```text
Capture separate desktop and mobile views. Open the new settings dialog and focus the changed controls.
```

The setting is repository-wide. If the same repository has entries for multiple base branches, ProPR keeps their preview policy synchronized.

The selected types are the ones agents capture on their own. A type you didn't select is still captured and published when a request explicitly asks for it, for example a follow-up comment asking for a video walkthrough when only **Images** is selected. A repository workflow's `previews.types` is a hard limit: when an agent produces a type that list excludes, the file is discarded and the PR or comment says so under **Preview not published**.

The CLI can turn previews on or off and set capture options:

```bash
propr repo add owner/repo --visual-previews --preview-types image,video \
  --preview-instructions "Capture desktop and mobile views."
propr repo toggle owner/repo --visual-previews --preview-types image
propr repo toggle owner/repo --no-visual-previews
```

## What The Agent Captures

When enabled, the implementation agent evaluates the completed change:

- If the result is perceptible visually, it captures the changed state with relevant project tooling such as Playwright, Storybook, a browser, an emulator, or a project-native renderer.
- If the change has no visible result, it does not create placeholder media.
- Captures focus on the change rather than generic application screens and must not contain credentials, personal data, or unrelated content.
- If capture is blocked, the agent can recommend the concrete browser, emulator, or media tool that should be added to the agent image.

### What the agent environment needs

Screenshots and recordings need headless Chromium's system libraries (NSS, GBM, X11, ATK, ALSA, CUPS, Pango and their fonts). Video previews also need `ffmpeg` with an H.264 encoder: the agent uses it to encode MP4 or GIF and to shrink a recording under the publication limits. Without `ffmpeg`, a recording stays in Playwright's WebM at best. Each repository installs its own Playwright browser build during the run, so the agent environment supplies only what that browser links against.

| Runtime | What it includes |
| --- | --- |
| Docker and Fly Machines with the published `propr/agent` image | From 0.9.5: Chromium's system libraries and fonts from Debian, and a static `ffmpeg` with libx264 in `/usr/local/bin`. Older images have neither, so headless Chromium cannot start. |
| Sprites | Sprite setup installs the same libraries with apt and the same static `ffmpeg` (x86_64 Sprites only). If either install fails, setup continues and the worker logs a warning. |
| A custom agent image (an agent's own Docker image, or `PROPR_FLY_IMAGE`) | Whatever you install. Add the `VISUAL_PREVIEW_APT_VERSION_PREFIXES` package list from `Dockerfile.agent` (Debian bookworm names) and an `ffmpeg` with libx264, such as the static build `Dockerfile.agent`'s `ffmpeg-static` stage installs. |

The image and Sprites use a static `ffmpeg` instead of the distribution's package, which adds about 420 MiB of shared libraries to every Fly Machine and Sprite cold start. The build is pinned in `Dockerfile.agent` (`FFMPEG_STATIC_VERSION`, `FFMPEG_STATIC_RELEASE`, `FFMPEG_STATIC_ARCHIVE`, `FFMPEG_STATIC_SHA256` and `FFMPEG_STATIC_URL`): a tagged month-end [FFmpeg-Builds](https://github.com/FFmpeg-Builds/FFmpeg-Builds) release whose archive must match the committed SHA-256 before anything is installed. Sprites receive the same pins from the worker. Only `ffmpeg` is installed; previews do not use `ffprobe`.

To check before a run fails silently:

- `propr doctor` runs the local agent image offline and reports **Visual preview tools**: missing Chromium libraries or a missing `ffmpeg`.
- `propr admission` shows **Visual previews: images …, video …** for the default runtime, with the reason when they are unavailable or unknown. On Sprites this is the result of the latest Sprite setup. See [Fly runtimes](../tutorials/setup-fly.md#visual-previews-on-fly-runtimes).

When capture is blocked anyway, the agent records the missing tool in the manifest's `toolSuggestions`.

Agents generate media under the transient `.propr/previews/` runtime directory and may use `.propr/preview-src/` for preview-only source material. Optional titles, descriptions, and tool recommendations are recorded in `.propr/previews/manifest.json`. Before committing, ProPR copies accepted files to worker-owned temporary storage and removes both runtime directories from the worktree. A second safeguard at the commit boundary excludes them from work output, so preview artifacts are never included in the implementation commit.

Supported image formats are PNG, JPEG, GIF, SVG, and WebP. Supported video formats are MP4, MOV, and WebM; H.264 MP4 is the most broadly compatible choice. GitHub inline publication limits and original-evidence staging limits are separate, as described below.

## Publication And Upload Failures

ProPR first tries a GitHub attachment when an upload credential is available. If GitHub cannot publish the attachment, ProPR Connect Plus can serve an eligible image inline when the relay returns an inline URL during finalization. GitHub's image proxy can load it without signing in. The PR displays **Shown from ProPR Connect** next to the image and keeps the separate authenticated **Full-size original** link. If neither inline path succeeds, ProPR links the original when available and explains the fallback.

On **Repositories → Settings → Visual previews**, **Connect Plus inline images** defaults to **Public repositories only**. Private and internal repositories get authenticated originals unless you explicitly select **Allow public image links**. Select **Authenticated originals only** to keep Connect derivatives disabled on any repository. Anyone with the image URL can load the derivative, even without repository access. This setting applies to future publication. Deleting a published preview through the Connect API revokes its image URL. GitHub or another viewer may retain a cached copy.

For follow-ups, ProPR uploads media and then updates the existing progress comment. Preview staging files are removed once publication has settled.

Preview generation is evidence, not a replacement for automated tests. A preview failure does not discard an otherwise valid implementation; the PR explains missing tool support when the agent can identify it.

### GitHub attachment capacity

Each repository has a **GitHub attachment plan** setting under its visual-preview controls:

- `auto` (default): best-effort detection of the attachment uploader's account plan using `GET /user` with the already-configured upload credential. Detection applies only when the repository owner matches the authenticated user. Only recognized, explicit paid plans enable larger videos.
- `free`: enforce Free limits regardless of detection.
- `paid`: explicitly enable paid video capacity for this repository.

PNG, JPEG, GIF, SVG, and WebP images always have a **10 MiB** inline attachment limit. MP4, MOV, and WebM videos have a **10 MiB** limit for Free and **100 MiB** for paid. Other content types are unsupported. GitHub publishers validate every inline candidate against these limits before any GitHub request; GitHub can still reject an eligible upload.

Original-evidence staging has its own safety capacity. Without a managed-storage capability, it defaults to the legacy image and video limits above. A trusted runtime resolver can supply `originalEvidenceCapability.maxBytes` from managed storage; staging honors that maximum, capped at **500 MiB** per original, independently of the GitHub plan. This capability is never accepted from stored repository settings. Prepared evidence retains supported originals within that safety limit and includes their size and structured `githubInline` eligibility/reason, even when they cannot be uploaded inline. The agent prompt describes both limits separately. The managed publisher links finalized originals independently of inline eligibility; it does not resize originals to fit GitHub.

If credentials are absent, GitHub omits the plan, or the API is ambiguous or unavailable, `auto` reports **Using the Free plan limits** and applies the conservative Free limits. Detection does not request broader OAuth scopes, GitHub App permissions, billing access, or changes to Connect. Organization membership and repository visibility do not establish the uploading account's paid status.

The repository settings API exposes `visualPreview.githubAttachmentPlan` and the read-only `visualPreview.githubAttachmentCapacity` (detected/effective plan, resolution source, and byte limits). Only the override is persisted; the server recomputes capacity. `propr repo list` displays the override and resolved limits. To change it:

```sh
propr repo toggle owner/repo --github-attachment-plan paid
propr repo toggle owner/repo --github-attachment-plan auto
```

This policy does not change staging: `.propr/previews` and `.propr/preview-src` remain transient runtime directories and are removed before commit.

## Managed Original Storage (Plus)

**Settings → Integrations & MCP → Visual preview uploads** also shows managed preview
storage availability and explains when Connect Plus can publish inline images without an upload token. ProPR uses the existing Connect `account_status` Plus
entitlement, a live routing connection, and Connect's storage-enabled status.
Community installations, offline Connect connections, and relays without the
storage endpoints continue to publish GitHub attachments.

When available, the worker stores the exact accepted evidence bytes after
attempting GitHub attachments. Originals can be stored even when they exceed
GitHub attachment limits. A finalized artifact contributes its stable, authenticated Connect viewer URL. An inline image uses a separate URL on Connect. Presigned object URLs and object keys stay server-side. Storage failures do not interrupt eligible GitHub uploads. The
standard installation quota is 25 GiB, maximum original object size is 500 MiB,
and retention is 90 days. Settings display the server's effective values when
available; otherwise these standard values are explicitly labeled as defaults.
Managed originals use the server-reported object and quota limits independently of
GitHub inline capacity. The hybrid publisher links every successfully finalized original and
includes a GitHub attachment only when a fresh file check fits the resolved capacity. Consequently,
an oversized video can publish as an authenticated-original link without transcoding; the attachment
plan setting above controls paid-plan video inline capacity. The override never grants Plus or raises Connect limits.


The administrator-only `GET /api/config/preview-storage` API returns
`{ version: 1, state, enabled, effective }`. `state` is `enabled`, `plus_required`,
`disabled`, or `unavailable`. `effective` contains validated server limits or
`null`; credentials, presigned URLs, and viewer tokens are never included.

The relay API and client contract are documented in
[Preview storage relay contract](../architecture/preview-storage-relay.md).

### Publication outcomes

| Situation | What reviewers see |
| --- | --- |
| Plus, original finalized, GitHub upload succeeds | Inline GitHub media and an authenticated original link with retention expiry. |
| Plus, original finalized, GitHub attachment unavailable, public image links allowed | Inline image from Connect when finalize returns an inline URL, plus the authenticated original link. |
| Plus, original finalized, neither inline path available | Authenticated original link and the reason inline publication was unavailable. |
| Quota exceeded, upload/object expired, or Connect unavailable | Eligible GitHub media remains available; managed evidence gets fallback text. No expired grant or expired original is linked. |
| Community or older relay without storage endpoints | Existing GitHub-only behavior and size limits; upload failure produces text with no local links. |
| No visible change | No preview is generated. |

Private repository originals require Connect sign-in and repository authorization
on every viewer request. Possession of the URL does not grant access. Retention
expiry removes access to the original; it does not remove an independently
published GitHub attachment. Connect viewer authentication and deletion are
server responsibilities; the client validates the trusted origin, metadata, and
future retention timestamp before publishing a link.

See [managed preview operations](../operations/propr-connect.md#managed-preview-storage-operations)
for quota recovery, offline behavior, log handling, and release validation.

## View previews and recover private images

Task and goal details show published previews beside the work that produced them. Select an image to open the lightbox; double-click to zoom, use arrow keys to move between images and Escape to close it. Videos use their playback controls. [MCP](./mcp.md) clients can list a task's or pull request's published previews with `list_visual_previews` and fetch a downscaled image with `get_visual_preview`; videos are metadata only there and open on GitHub.

![Task detail showing published visual evidence in the full-width preview gallery](/img/screenshots/0.9.0/previews.png)

Private GitHub attachments use ProPR's authenticated media endpoint, including through the desktop network boundary. If an image is unavailable, follow the displayed diagnostic and check that the current GitHub authorization can read that repository and PR. Reauthenticate with GitHub when requested; a public attachment URL alone does not grant access to private evidence. Managed-original viewer links have their own Connect sign-in and repository authorization requirements. See [Desktop troubleshooting](../operations/desktop-application.md#troubleshooting) for the distinction between GitHub reauthorization and re-pairing an instance.

## Next steps

- [Repository workflow file](/docs/features/repository-workflow)
- [Desktop application](/docs/operations/desktop-application)

## Preview an existing PR without changing it

On an open same-repository PR, a human with write access can comment:

- `/preview`: generate the repository's configured default formats.
- `/preview image Show the checkout confirmation at phone width`: request an image.
- `/preview video Record the filter interaction`: request a video.

`/preview` starts a normal agent run on the PR branch with the prompt "Generate a visual preview of this pull request", followed by any instructions you add on the same line or the lines below. The agent uses the PR's model, the repository's capture instructions and the same tooling as previews made during implementation, and the result appears in the run's PR comment. No extra worker setup is needed.

The run only keeps preview evidence: it never commits or pushes, so anything else the agent changes while capturing is discarded. If the changes are not visible to a user, or a capture tool is missing, the comment says so.

The repository must have visual previews enabled. A base-branch workflow may restrict the available formats.
