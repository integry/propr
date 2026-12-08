#!/usr/bin/env bash
# Regenerate THIRD_PARTY_LICENSES.md with the full license text for every
# production dependency. Run before a release so the notice stays current.
# Requires the pinned root dependency tree (npm ci); a clean checkout fails
# instead of overwriting the notice with an incomplete one.
#
# Usage: scripts/generate-notices.sh
#
# The notice is an agent bundle content file (build-images.sh and
# packages/core/src/agents/version/versionService.ts hash it into the agent
# image tag), so its bytes must depend only on the commit, never on the day it
# is built. The `Generated:` date therefore comes from, in order:
#   1. NOTICES_DATE=YYYY-MM-DD (explicit override)
#   2. SOURCE_DATE_EPOCH (reproducible-builds convention)
#   3. the author date (UTC) of the last commit that changed package-lock.json,
#      i.e. when the inventory last changed - or today while package-lock.json
#      has uncommitted changes, since the commit carrying it is being authored
#   4. the date already in THIRD_PARTY_LICENSES.md (no git or shallow history)
#   5. today (UTC)
# The commit's own date (BUILD_DATE) cannot be used: a committed notice can
# never contain the date of the commit that adds it, so it would never match.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

FINAL="THIRD_PARTY_LICENSES.md"

utc_date_from_epoch() {
  node -e 'const s = process.argv[1];
    if (!/^\d+$/.test(s)) process.exit(1);
    process.stdout.write(new Date(Number(s) * 1000).toISOString().slice(0, 10));' "$1"
}

resolve_notice_date() {
  local epoch existing
  if [[ -n "${NOTICES_DATE:-}" ]]; then
    if [[ ! "$NOTICES_DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
      echo "NOTICES_DATE must be YYYY-MM-DD, got: $NOTICES_DATE" >&2
      return 1
    fi
    printf '%s\n' "$NOTICES_DATE"
    return
  fi
  if [[ -n "${SOURCE_DATE_EPOCH:-}" ]]; then
    utc_date_from_epoch "$SOURCE_DATE_EPOCH" \
      || { echo "SOURCE_DATE_EPOCH must be a Unix timestamp, got: $SOURCE_DATE_EPOCH" >&2; return 1; }
    echo
    return
  fi
  if [[ "$(git rev-parse --show-toplevel 2>/dev/null)" == "$REPO_ROOT" ]] \
    && [[ "$(git rev-parse --is-shallow-repository 2>/dev/null)" == "false" ]]; then
    if ! git diff --quiet HEAD -- package-lock.json 2>/dev/null; then
      date -u +%Y-%m-%d
      return
    fi
    epoch="$(git log -1 --format=%at -- package-lock.json 2>/dev/null || true)"
    if [[ -n "$epoch" ]]; then
      utc_date_from_epoch "$epoch"
      echo
      return
    fi
  fi
  existing="$(sed -n 's/^Generated: \([0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}\)$/\1/p' "$FINAL" 2>/dev/null | head -n 1)"
  if [[ -n "$existing" ]]; then
    printf '%s\n' "$existing"
    return
  fi
  date -u +%Y-%m-%d
}

DATE="$(resolve_notice_date)"

node scripts/validate-third-party-notices.mjs installed

# Build into a temporary file so a failed run never leaves a partial notice
# where Docker image builds would copy it.
OUT="$(mktemp "${TMPDIR:-/tmp}/propr-third-party-licenses.XXXXXX")"
trap 'rm -f "$OUT"' EXIT

echo "Generating $FINAL (this takes ~30s) …"

# --- Header -----------------------------------------------------------------
cat > "$OUT" <<EOF
Third-Party Licenses
====================

This file lists every third-party package bundled in the Propr Docker images,
its license, and (where required) the full license text.

Generated: $DATE
See NOTICE for a higher-level summary and end-user obligations.

---

EOF

cat >> "$OUT" <<'EOF'
## Debian base image and system packages

The unified `propr/agent` image is based on `node:22-bookworm-slim` and
installs system packages from Debian repositories,
including bash, build-essential, git, curl, ca-certificates, procps,
tini, ripgrep, gosu, and python3. GitHub CLI (`gh`) is installed from
the official GitHub CLI apt repository at cli.github.com.
See the Debian package tracker for per-package licensing details:
https://tracker.debian.org/

---

## Alpine base image and system packages

The `propr/app` and `propr/launcher` images still use Alpine Linux base images
and install Alpine system packages including git, curl, jq, sudo, docker-cli,
tini, valkey (BSD-3-Clause; used by the Fly dashboard launch), python3, make,
and g++. See Alpine package metadata for per-package
licensing details:
https://pkgs.alpinelinux.org/packages

---

EOF

# --- AI CLIs (proprietary / Apache) — full text ----------------------------
for entry in \
  "@anthropic-ai/claude-code|node_modules/@anthropic-ai/claude-code/LICENSE.md" \
  "@anthropic-ai/sdk|node_modules/@anthropic-ai/sdk/LICENSE" \
; do
  pkg="${entry%%|*}"
  path="${entry##*|}"
  if [ ! -f "$path" ]; then
    echo "Missing bundled license text: $path" >&2
    exit 1
  fi
  ver=$(node -p "require('./${path%/LICENSE*}/package.json').version")
  {
    echo "## $pkg@$ver"
    echo ""
    echo '```'
    cat "$path"
    echo '```'
    echo ""
  } >> "$OUT"
done

# @openai/codex, Antigravity CLI, @opencode/cli, mistral-vibe, and
# @earendil-works/pi-coding-agent are installed only in the agent image (not in
# root node_modules). Reference their licenses.
cat >> "$OUT" <<'EOF'
## @openai/codex (installed in propr/agent image)

Licensed under the Apache License, Version 2.0.
Source: https://github.com/openai/codex

## Antigravity CLI (installed in propr/agent image)

Licensed under Google Terms of Service for Google Products and Antigravity
supplemental terms.
Source: https://codeassist.google/

## @opencode/cli (installed in propr/agent image)

Licensed under the MIT License (verified from the published npm package metadata).
Source: https://github.com/anomalyco/opencode


## mistral-vibe (installed in propr/agent image)

Licensed under the Apache License, Version 2.0.
Source: https://github.com/mistralai/mistral-vibe

## @earendil-works/pi-coding-agent (installed in propr/agent image)

Licensed under the MIT License (verified from the published npm package
metadata of the package and its @earendil-works dependencies).
Source: https://github.com/earendil-works/pi

## FFmpeg (installed in propr/agent image and on Sprites)

A static GPL build from FFmpeg-Builds (it includes libx264 and other GPL
libraries), installed as `/usr/local/bin/ffmpeg` for visual previews.
Licensed under the GNU General Public License, version 3 or later. The
build's license text is in the image at `/usr/share/licenses/ffmpeg/LICENSE.txt`.
The pinned release and archive are the `FFMPEG_STATIC_*` ARGs in
`Dockerfile.agent`.
Source: https://ffmpeg.org/ and https://github.com/FFmpeg-Builds/FFmpeg-Builds

---

## Apache License 2.0 (full text)

```
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of tracking or improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

---

EOF

# --- All npm production deps via license-checker ----------------------------
{
  echo "## All Propr npm production dependencies"
  echo ""
  echo "Generated by \`license-checker --production\`. Each package listed"
  echo "below is bundled in the propr/app image under the stated license."
  echo ""
  echo '```'
  npx --yes license-checker --production --summary 2>/dev/null || echo "(license-checker failed; install it with: npm i -D license-checker)"
  echo '```'
  echo ""
  echo "### Full per-package list"
  echo ""
  echo '```'
  npx --yes license-checker --production --csv --out /dev/stdout 2>/dev/null \
    | head -500 || echo "(full list generation failed)"
  echo '```'
} >> "$OUT"

node scripts/validate-third-party-notices.mjs file "$OUT"
chmod 644 "$OUT"
mv "$OUT" "$FINAL"
trap - EXIT
wc -l "$FINAL" | awk '{print "✓ wrote " $2 " (" $1 " lines)"}'
