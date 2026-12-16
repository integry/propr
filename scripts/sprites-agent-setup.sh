#!/bin/bash
# Provisions a Fly Sprite for ProPR agent runs (the Sprites agent runtime).
#
set -euo pipefail

log() { echo "ProPR Sprite setup: $*" >&2; }
die() { log "$*"; exit 1; }

# Sprites ship Node through an nvm shim (/.sprite/bin/node) that only the
# default user's PATH contains; sudo's secure_path drops it, so root and the
# node user would have no node. Link the shim's real bin directory's node, npm
# and npx into <target dir> (a directory on every PATH).
link_sprite_node() {
    local shim="$1" target_dir="$2" real_node
    [ -x "$shim" ] || return 0
    real_node="$("$shim" -p 'process.execPath' 2>/dev/null || true)"
    if [ -z "$real_node" ] || [ ! -x "$real_node" ]; then return 0; fi
    link_node_dir "$(dirname "$real_node")" "$target_dir"
}

# node is linked; npm and npx get wrappers that run them from their own
# directory, because npm's launcher finds npm-cli.js relative to the path it was
# started as (through a symlink in <target dir> it would look under <target dir>/../lib).
link_node_dir() {
    local real_dir="$1" target_dir="$2" bin
    log "linking node, npm and npx from $real_dir into $target_dir"
    if [ -e "$real_dir/node" ]; then ln -sf "$real_dir/node" "$target_dir/node"; fi
    for bin in npm npx; do
        if [ -e "$real_dir/$bin" ]; then
            rm -f "$target_dir/$bin"
            printf '#!/bin/sh\nexec %q "$@"\n' "$real_dir/$bin" > "$target_dir/$bin"
            chmod 755 "$target_dir/$bin"
        fi
    done
    hash -r
}

# Sprites 2 has no /.sprite/bin/node: it manages Node with a system-wide mise
# (<mise>, installs under <installs dir>/node/<version>), whose shims are not on
# sudo's secure_path either. When no node is on PATH, link mise's Node
# (`mise which node`, else the newest installed version) into <target dir>.
link_mise_node() {
    local mise="$1" installs="$2" target_dir="$3" real_node=""
    command -v node >/dev/null 2>&1 && return 0
    if [ -x "$mise" ]; then real_node="$("$mise" which node 2>/dev/null || true)"; fi
    if [ -z "$real_node" ] || [ ! -x "$real_node" ]; then
        local candidate
        real_node="$(for candidate in "$installs"/node/*/bin/node; do
            if [ -x "$candidate" ]; then
                printf '%s\t%s\n' "$(basename "$(dirname "$(dirname "$candidate")")")" "$candidate"
            fi
        done | sort -V -k1,1 | tail -n 1 | cut -f2)"
    fi
    if [ -z "$real_node" ] || [ ! -x "$real_node" ]; then return 0; fi
    link_node_dir "$(dirname "$real_node")" "$target_dir"
}

installed_version() { "$@" --version 2>/dev/null | head -n 1 || true; }
# Installs <package>@<version> under $npm_prefix and links <bin name> into
# $bin_dir. npm 12 (on Sprites) blocks install scripts that allowScripts does
# not cover, which leaves Claude Code without its native binary, so the pinned
# package's own scripts are allowed explicitly.
pin_npm_cli() {
    local package="$1" version="$2" bin_name="$3"
    if ! installed_version "$npm_prefix/bin/$bin_name" | grep -qF "$version"; then
        log "installing $package@$version"
        npm install --global --no-fund --no-audit --allow-scripts="$package" --prefix "$npm_prefix" "$package@$version" >&2
    fi
    ln -sf "$npm_prefix/bin/$bin_name" "$bin_dir/$bin_name"
    ln -sf "$bin_dir/$bin_name" "/usr/local/bin/$bin_name"
    installed_version "$bin_dir/$bin_name" | grep -qF "$version" || die "$bin_name is not at the pinned version $version"
}

# Locate npm's bundled node-gyp without treating our /usr/local/bin/npm wrapper
# as the npm package. For wrapped npm, node is still linked to the installation
# whose original npm launcher the wrapper executes; this works on later setups too.
bundled_npm_node_gyp() {
    local node_bin npm real_npm launcher cli gyp
    npm="$(command -v npm)"
    node_bin="$(readlink -f "$(command -v node)")"
    real_npm="${node_bin%/*}/npm"
    for launcher in "$npm" "$real_npm"; do
        [ -x "$launcher" ] || continue
        cli="$(readlink -f "$launcher")" || continue
        if [ "${cli##*/}" = npm-cli.js ]; then
            gyp="${cli%/*}/../node_modules/node-gyp/bin/node-gyp.js"
        elif [ "$launcher" = "$real_npm" ]; then
            # mise uses a regular launcher whose npm package lives beside bin/.
            gyp="${node_bin%/*}/../lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js"
        else
            continue
        fi
        if [ -f "$gyp" ] && [ -r "$gyp" ]; then printf '%s\n' "$gyp"; return 0; fi
    done
    return 1
}

# Installs Agent Tank <version> under $npm_prefix and applies <patch> (when
# given), like Dockerfile.agent's agent-tank-cli stage. Its node-pty
# dependency is native: npm's install-script allowlist covers agent-tank
# only, so node-pty is built explicitly when it does not load.
pin_agent_tank() {
    local version="$1" patch="${2:-}" package_dir="$npm_prefix/lib/node_modules/agent-tank" marker pty node_gyp
    marker="$package_dir/.propr-installed"
    if [ "$(cat "$marker" 2>/dev/null)" != "$version $( [ -n "$patch" ] && sha256sum "$patch" | cut -d' ' -f1 )" ]; then
        log "installing agent-tank@$version"
        rm -rf "$package_dir"
        npm install --global --no-fund --no-audit --allow-scripts=agent-tank --prefix "$npm_prefix" "agent-tank@$version" >&2
        if [ -n "$patch" ]; then (cd "$package_dir" && git apply "$patch") || die "could not apply the Agent Tank patch"; fi
        pty="$(find "$package_dir" -path '*/node_modules/node-pty' -type d -print -quit)"
        if [ -n "$pty" ] && ! (cd "$pty" && node -e 'require(".")' >/dev/null 2>&1); then
            log "building node-pty for Agent Tank"
            if ! command -v make >/dev/null 2>&1 || ! command -v g++ >/dev/null 2>&1; then
                DEBIAN_FRONTEND=noninteractive apt-get update -qq >&2
                DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends build-essential >&2
            fi
            node_gyp="$(bundled_npm_node_gyp)" || die "could not locate npm's bundled node-gyp for Agent Tank"
            (cd "$pty" && node "$node_gyp" rebuild >&2) || die "could not build node-pty for Agent Tank"
        fi
        echo "$version $( [ -n "$patch" ] && sha256sum "$patch" | cut -d' ' -f1 )" > "$marker"
    fi
    ln -sf "$npm_prefix/bin/agent-tank" "$bin_dir/agent-tank"
    ln -sf "$bin_dir/agent-tank" /usr/local/bin/agent-tank
    installed_version "$bin_dir/agent-tank" | grep -qF "$version" || die "agent-tank is not at the pinned version $version"
}

# Verify the same CLI contract as Dockerfile.agent with an isolated Pi home.
verify_pi_cli() (
    local cli="$1" version="$2" work flag
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    export PI_CODING_AGENT_DIR="$work/agent" PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 PI_OFFLINE=1
    [ "$("$cli" --version)" = "$version" ] || die "pi is not at the pinned version $version"
    "$cli" --help > "$work/help" 2>&1
    for flag in --mode --print --model --thinking --tools --no-builtin-tools --session-dir --no-approve; do
        grep -qE "(^|[[:space:],])${flag}([=[:space:],]|\$)" "$work/help" || die "pi --help does not list ${flag}"
    done
)

# Installs uv <version> (Dockerfile.agent's uv image pin) into $bin_dir from its
# release archive, checked against the release's published SHA-256.
pin_uv() {
    local version="$1" arch work archive url
    if installed_version "$bin_dir/uv" | grep -qF "uv $version"; then return 0; fi
    case "$(uname -m)" in
        x86_64|amd64) arch=x86_64 ;;
        aarch64|arm64) arch=aarch64 ;;
        *) die "no uv release for $(uname -m)" ;;
    esac
    log "installing uv $version"
    work="$(mktemp -d)"
    archive="uv-$arch-unknown-linux-gnu.tar.gz"
    url="https://github.com/astral-sh/uv/releases/download/$version/$archive"
    curl --fail --show-error --silent --location --connect-timeout 20 --max-time 300 --retry 5 --retry-all-errors -o "$work/$archive" "$url"
    curl --fail --show-error --silent --location --connect-timeout 20 --max-time 60 --retry 5 --retry-all-errors -o "$work/$archive.sha256" "$url.sha256"
    (cd "$work" && sha256sum -c "$archive.sha256" >&2) || die "uv $version archive checksum mismatch"
    tar -xzf "$work/$archive" -C "$work"
    install -m 0755 "$work/uv-$arch-unknown-linux-gnu/uv" "$work/uv-$arch-unknown-linux-gnu/uvx" "$bin_dir/"
    rm -rf "$work"
    installed_version "$bin_dir/uv" | grep -qF "uv $version" || die "uv is not at the pinned version $version"
}

# Installs mistral-vibe <version> on uv-managed Python <python> (mistral-vibe
# publishes only cp312 wheels), as Dockerfile.agent's vibe-cli stage does.
# The tool and the interpreter live under /opt/uv, readable by node, at the
# image's paths (the prompt-file adapter's shebang names the tool's Python).
pin_vibe() {
    local version="$1" python="$2"
    export UV_TOOL_DIR=/opt/uv/tools UV_TOOL_BIN_DIR="$bin_dir" UV_PYTHON_INSTALL_DIR=/opt/uv/python UV_CACHE_DIR=/opt/uv/cache
    if ! installed_version "$bin_dir/vibe" | grep -qF "$version"; then
        log "installing mistral-vibe $version on Python $python"
        "$bin_dir/uv" tool install --force --python "$python" "mistral-vibe==$version" >&2
        "$bin_dir/uv" cache clean >&2 || true
        rm -rf "$UV_CACHE_DIR"
    fi
    chmod -R a+rX /opt/uv
    if [ ! -e "$bin_dir/vibe-acp" ]; then ln -s "$bin_dir/vibe" "$bin_dir/vibe-acp"; fi
    ln -sf "$bin_dir/vibe" /usr/local/bin/vibe
    ln -sf "$bin_dir/vibe-acp" /usr/local/bin/vibe-acp
    installed_version su-exec node "$bin_dir/vibe" | grep -qF "$version" || die "vibe is not at the pinned version $version"
}

# su-exec compatible shim over setpriv: like su-exec and gosu, it sets HOME
# to the target user's home (setpriv alone keeps the caller's, e.g. /root).
write_privilege_shim() {
    cat > "$1" <<'SHIM'
#!/bin/sh
# su-exec compatible: <user>[:<group>] <command> [args...]
set -e
spec="$1"; shift
user="${spec%%:*}"
if [ "$user" != "$spec" ]; then group="${spec#*:}"; else group="$(id -gn "$user")"; fi
home="$(getent passwd "$user" | cut -d: -f6)"
if [ -n "$home" ]; then HOME="$home"; export HOME; fi
exec setpriv --reuid="$(id -u "$user")" --regid="$(getent group "$group" | cut -d: -f3)" --clear-groups --no-new-privs -- "$@"
SHIM
    chmod 755 "$1"
}

# The image's git configuration for <user>, written to <home>/.gitconfig. HOME
# is explicit: setup runs under sudo with HOME=/root, which a privilege drop
# need not change, and git would then target root's unwritable ~/.gitconfig.
configure_agent_git() {
    local user="$1" home="$2"
    su-exec "$user" env HOME="$home" git config --global user.name "ProPR Agent Bot"
    su-exec "$user" env HOME="$home" git config --global user.email "agent-bot@propr.dev"
    su-exec "$user" env HOME="$home" git config --global init.defaultBranch main
    su-exec "$user" env HOME="$home" git config --global --replace-all safe.directory '*'
}

verify_node_sudo() {
    local sudo_listing
    # Some sudo versions return success even for an explicit denial.
    sudo_listing="$(LC_ALL=C sudo -l -U node 2>&1)" || true
    case "$sudo_listing" in
        *"may run the following"*) die "node has sudo privileges" ;;
        *"User node is not allowed to run sudo"*) ;;
        *) die "could not verify sudo privileges for node: $sudo_listing" ;;
    esac
}

# Playwright Chromium's native dependencies for the Ubuntu 26.04 Sprite base.
# Keep the libraries and fonts in the clean checkpoint. Repositories select
# their own Playwright version and download its matching browser as node.
# Dockerfile.agent installs the same set for Fly Machines and local Docker.
# ffmpeg comes from install_static_ffmpeg, not apt.
install_chromium_dependencies() {
    command -v apt-get >/dev/null 2>&1 || { log "Warning: apt-get is unavailable; visual previews on this Sprite will be unavailable"; return 0; }
    log "installing system libraries and fonts for Playwright Chromium previews"
    if ! DEBIAN_FRONTEND=noninteractive apt-get update -qq >&2 \
        || ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
            fontconfig fonts-dejavu-core fonts-liberation fonts-noto-color-emoji \
            libasound2t64 libatk-bridge2.0-0t64 \
            libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 \
            libfontconfig1 libfreetype6 libgbm1 libglib2.0-0t64 libnspr4 libnss3 \
            libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
            libxfixes3 libxkbcommon0 libxrandr2 >&2; then
        log "Warning: Chromium libraries could not be installed; visual previews on this Sprite will be unavailable"
        return 0
    fi

    local sans_serif
    if sans_serif="$(fc-match -f '%{spacing}:%{family}' sans-serif)"; then
        # Fontconfig reports proportional spacing as 0 or leaves it unset.
        case "$sans_serif" in :?*|0:?*) return 0 ;; esac
    fi
    log "Warning: could not verify a proportional sans-serif font for Chromium previews (${sans_serif:-no match})"
}

# Download limits for install_static_ffmpeg (seconds): one attempt, and the
# window in which curl may start another.
FFMPEG_ATTEMPT_MAX_SECONDS=240
FFMPEG_RETRY_WINDOW_SECONDS=120

# The static ffmpeg build Dockerfile.agent's ffmpeg-static stage installs
# (H.264 MP4/GIF previews and shrinking recordings under the publication caps),
# from the same FFMPEG_STATIC_* pins, checked against the pinned SHA-256 before
# anything is installed. Debian/Ubuntu's ffmpeg package is several hundred MiB
# larger. Python's tarfile extracts the .tar.xz, so xz need not be installed.
# Installs to <target> (default /usr/local/bin/ffmpeg). A failure leaves video
# previews unavailable; it never fails setup.
install_static_ffmpeg() {
    local version="$1" release="$2" archive="$3" sha256="$4" target="${5:-/usr/local/bin/ffmpeg}" work url installed=""
    [ -x "$target" ] && installed="$("$target" -hide_banner -version 2>/dev/null)" || true
    case "${installed%%$'\n'*}" in "ffmpeg version $version"*) return 0 ;; esac
    case "$(uname -m)" in
        x86_64|amd64) ;;
        *) log "Warning: the pinned static ffmpeg is x86_64 only; video previews on this $(uname -m) Sprite will be unavailable"; return 0 ;;
    esac
    log "installing static ffmpeg $version"
    work="$(mktemp -d)"
    url="https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/$release/$archive.tar.xz"
    # The worker gives this whole script 20 minutes (spritesProvisioning.ts), and
    # the steps after this one still have to run. Each attempt is capped by
    # --max-time and a stalled transfer (under 16 KiB/s for 30 s) is cut short;
    # curl starts no new attempt once --retry-max-time has passed, so the
    # download gives up within FFMPEG_RETRY_WINDOW_SECONDS +
    # FFMPEG_ATTEMPT_MAX_SECONDS (6 minutes) and falls through to the warning below.
    if ! curl --fail --show-error --silent --location --connect-timeout 20 \
            --max-time "$FFMPEG_ATTEMPT_MAX_SECONDS" --speed-limit 16384 --speed-time 30 \
            --retry 3 --retry-delay 2 --retry-max-time "$FFMPEG_RETRY_WINDOW_SECONDS" --retry-all-errors \
            -o "$work/ffmpeg.tar.xz" "$url" >&2; then
        log "Warning: static ffmpeg $version could not be downloaded; video previews on this Sprite will be unavailable"
    elif ! echo "$sha256  $work/ffmpeg.tar.xz" | sha256sum -c - >&2; then
        log "Warning: static ffmpeg $version archive checksum mismatch; video previews on this Sprite will be unavailable"
    elif ! /usr/bin/python3 -I -c 'import shutil, sys, tarfile; tar = tarfile.open(sys.argv[1], "r:xz"); shutil.copyfileobj(tar.extractfile(sys.argv[2] + "/bin/ffmpeg"), open(sys.argv[3], "wb"))' \
            "$work/ffmpeg.tar.xz" "$archive" "$work/ffmpeg" >&2; then
        log "Warning: static ffmpeg $version could not be extracted; video previews on this Sprite will be unavailable"
    else
        install -m 0755 "$work/ffmpeg" "$target"
    fi
    rm -rf "$work"
}

# Every shared library headless Chromium links against (its own NEEDED entries
# plus those of the library packages above, one or more sonames per package,
# and libexpat/libudev from the base system); a missing one means
# Chromium cannot start. Keep in step with CHROMIUM_PROBE_LIBRARIES in
# packages/cli/src/commands/visualPreviewToolsCheck.ts.
CHROMIUM_PROBE_LIBRARIES="libasound.so.2 libatk-bridge-2.0.so.0 libatk-1.0.so.0 libatspi.so.0 libcairo.so.2 \
libcups.so.2 libdbus-1.so.3 libdrm.so.2 libfontconfig.so.1 libfreetype.so.6 \
libgbm.so.1 libglib-2.0.so.0 libgobject-2.0.so.0 libgio-2.0.so.0 \
libnspr4.so libplc4.so libplds4.so libnss3.so libnssutil3.so libsmime3.so \
libpango-1.0.so.0 libX11.so.6 libxcb.so.1 libXcomposite.so.1 libXdamage.so.1 \
libXext.so.6 libXfixes.so.3 libxkbcommon.so.0 libXrandr.so.2 libexpat.so.1 libudev.so.1"

# Reports what visual previews this Sprite can produce, as one machine-readable
# line the worker records for the runtime capability report, plus a Warning
# line (surfaced in the worker log) for each missing piece. Never fails setup.
report_visual_preview_tools() {
    local chromium=available ffmpeg=available missing="" lib cached
    cached="$(ldconfig -p 2>/dev/null | awk 'NR > 1 { print $1 }')" || cached=""
    for lib in $CHROMIUM_PROBE_LIBRARIES; do
        grep -qxF "$lib" <<<"$cached" || missing="$missing $lib"
    done
    if [ -n "$missing" ]; then
        chromium=unavailable
        log "Warning: headless Chromium cannot start on this Sprite; missing shared libraries:$missing"
    fi
    if ! command -v ffmpeg >/dev/null 2>&1; then
        ffmpeg=unavailable
        log "Warning: ffmpeg is not installed on this Sprite; video previews cannot be encoded as MP4 or GIF"
    elif ! ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc=duration=1:size=64x64:rate=5 \
        -c:v libx264 -pix_fmt yuv420p -f mp4 -y /tmp/propr-ffmpeg-check.mp4 >&2 \
        || [ ! -s /tmp/propr-ffmpeg-check.mp4 ]; then
        ffmpeg=unavailable
        log "Warning: ffmpeg on this Sprite cannot encode H.264 MP4; video previews cannot be encoded"
    fi
    rm -f /tmp/propr-ffmpeg-check.mp4
    log "visual preview tools: chromium=$chromium ffmpeg=$ffmpeg"
}

# openssh-server for the per-run ProPR MCP reverse forward (scripts/sprites-mcp-forward.sh).
# Package scripts must not start a system sshd (it would listen on every
# address); the forward starts its own loopback-only sshd per run.
install_forward_sshd() {
    local policy=/usr/sbin/policy-rc.d had_policy=0
    if [ -x /usr/sbin/sshd ]; then return 0; fi
    command -v apt-get >/dev/null 2>&1 || { log "apt-get is unavailable; runs without a public ProPR MCP URL will be refused"; return 0; }
    log "installing openssh-server for the ProPR MCP reverse forward"
    if [ -e "$policy" ]; then had_policy=1; mv "$policy" "$policy.propr"; fi
    printf '#!/bin/sh\nexit 101\n' > "$policy"
    chmod 755 "$policy"
    if ! DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openssh-server >&2; then
        log "openssh-server could not be installed; runs without a public ProPR MCP URL will be refused"
    fi
    rm -f "$policy"
    if [ "$had_policy" = 1 ]; then mv "$policy.propr" "$policy"; fi
}

# Keep any packaged sshd from starting at boot and stop one that is running now.
disable_system_sshd() {
    if command -v systemctl >/dev/null 2>&1; then
        systemctl disable --now ssh.service ssh.socket sshd.service >/dev/null 2>&1 || true
        systemctl mask ssh.service ssh.socket sshd.service >/dev/null 2>&1 || true
    fi
    pkill -x sshd >/dev/null 2>&1 || true
}

# The forward's login user: no shell, no password (non-locked so key auth works without PAM).
ensure_forward_user() {
    local shell=/usr/sbin/nologin
    [ -x "$shell" ] || shell=/bin/false
    if ! id propr-mcp >/dev/null 2>&1; then
        useradd --system --no-create-home --home-dir /nonexistent --shell "$shell" --user-group propr-mcp
    fi
    [ "$(id -u propr-mcp)" != "0" ] || die "the propr-mcp user must not be root"
    usermod -p '*' propr-mcp
    for group in sudo wheel admin; do gpasswd -d propr-mcp "$group" >/dev/null 2>&1 || true; done
}

# Sourcing the script (the unit tests do) only defines the functions above.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

source_dir="${1:?usage: sprites-agent-setup.sh <directory with the entrypoint scripts>}"
: "${CLAUDE_CLI_VERSION:?CLAUDE_CLI_VERSION is required}"
: "${CODEX_CLI_VERSION:?CODEX_CLI_VERSION is required}"
: "${OPENCODE_CLI_VERSION:?OPENCODE_CLI_VERSION is required}"
: "${PI_CLI_VERSION:?PI_CLI_VERSION is required}"
: "${VIBE_CLI_VERSION:?VIBE_CLI_VERSION is required}"
: "${VIBE_PYTHON_VERSION:?VIBE_PYTHON_VERSION is required}"
: "${UV_VERSION:?UV_VERSION is required}"
: "${AGENT_TANK_CLI_VERSION:?AGENT_TANK_CLI_VERSION is required}"
: "${FFMPEG_STATIC_VERSION:?FFMPEG_STATIC_VERSION is required}"
: "${FFMPEG_STATIC_RELEASE:?FFMPEG_STATIC_RELEASE is required}"
: "${FFMPEG_STATIC_ARCHIVE:?FFMPEG_STATIC_ARCHIVE is required}"
: "${FFMPEG_STATIC_SHA256:?FFMPEG_STATIC_SHA256 is required}"


[ "$(id -u)" = "0" ] || die "must run as root (sudo -n)"
link_sprite_node /.sprite/bin/node /usr/local/bin
link_mise_node /usr/local/bin/mise /usr/local/share/mise/installs /usr/local/bin
for tool in node npm git curl tar sha512sum mkfifo tee stat install useradd sed readlink unshare mount find; do
    command -v "$tool" >/dev/null 2>&1 || die "required tool $tool is missing on this Sprite"
done

node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)' \
    || die "Pi requires Node.js 22.19 or later"
if [ ! -x /usr/bin/python3 ]; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq >&2
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends python3 >&2
fi
[ -x /usr/bin/python3 ] || die "/usr/bin/python3 is required"

prefix=/opt/propr
bin_dir="$prefix/bin"
npm_prefix="$prefix/npm"
mkdir -p "$bin_dir" "$npm_prefix"
chown root:root "$prefix" "$bin_dir"
chmod 755 "$prefix" "$bin_dir"
install -d -m 0700 -o "${SUDO_UID:?missing Sprite filesystem user}" "$prefix/inbox"

# --- node user -----------------------------------------------------------
if ! id node >/dev/null 2>&1; then
    useradd --create-home --home-dir /home/node --shell /bin/bash --user-group node
fi
[ "$(id -u node)" != "0" ] || die "the node user must not be root"
[ "$(getent passwd node | cut -d: -f6)" = "/home/node" ] || die "the node user's home must be /home/node"
for group in sudo wheel admin; do gpasswd -d node "$group" >/dev/null 2>&1 || true; done
rm -f /etc/sudoers.d/node
verify_node_sudo
mkdir -p /home/node/workspace /home/node/.local/bin
chown node:node /home/node /home/node/workspace /home/node/.local /home/node/.local/bin
chmod 755 /home/node

# --- privilege drop ------------------------------------------------------
if ! command -v su-exec >/dev/null 2>&1; then
    if command -v gosu >/dev/null 2>&1; then ln -sf "$(command -v gosu)" /usr/local/bin/su-exec
    else command -v setpriv >/dev/null 2>&1 || die "neither su-exec, gosu nor setpriv is available"; write_privilege_shim /usr/local/bin/su-exec; fi
fi
command -v gosu >/dev/null 2>&1 || ln -sf "$(command -v su-exec)" /usr/local/bin/gosu
[ "$(su-exec node id -u)" = "$(id -u node)" ] || die "su-exec cannot drop to the node user"

# --- pinned CLIs ---------------------------------------------------------
pin_npm_cli @anthropic-ai/claude-code "$CLAUDE_CLI_VERSION" claude
pin_npm_cli @openai/codex "$CODEX_CLI_VERSION" codex
pin_npm_cli @earendil-works/pi-coding-agent "$PI_CLI_VERSION" pi
verify_pi_cli "$bin_dir/pi" "$PI_CLI_VERSION"
# Dockerfile.agent's package choice: series 1 pins are opencode-ai, later ones @opencode/cli.
case "$OPENCODE_CLI_VERSION" in 1.*) opencode_package=opencode-ai ;; *) opencode_package=@opencode/cli ;; esac
pin_npm_cli "$opencode_package" "$OPENCODE_CLI_VERSION" opencode
pin_uv "$UV_VERSION"
pin_vibe "$VIBE_CLI_VERSION" "$VIBE_PYTHON_VERSION"
# The bundled usage probe (agent-tank --once --json) runs on a login Sprite.
agent_tank_patch=""
if [ -f "$source_dir/agent-tank.patch" ]; then agent_tank_patch="$source_dir/agent-tank.patch"; fi
pin_agent_tank "$AGENT_TANK_CLI_VERSION" "$agent_tank_patch"

if [ "$(installed_version "$bin_dir/agy")" != "$ANTIGRAVITY_CLI_VERSION" ]; then
    log "installing Antigravity CLI $ANTIGRAVITY_CLI_VERSION"
    work="$(mktemp -d)"
    curl --fail --show-error --silent --location --connect-timeout 20 --max-time 300 --retry 5 --retry-all-errors \
        -o "$work/agy.tar.gz" \
        "https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_CLI_VERSION}-${ANTIGRAVITY_CLI_RELEASE_ID}/linux-x64/cli_linux_x64.tar.gz"
    echo "${ANTIGRAVITY_CLI_SHA512}  $work/agy.tar.gz" | sha512sum -c - >&2
    [ "$(tar -tzf "$work/agy.tar.gz")" = antigravity ] || die "unexpected Antigravity CLI archive layout"
    tar -xzf "$work/agy.tar.gz" -C "$work" antigravity
    install -m 0755 "$work/antigravity" "$bin_dir/agy"
    rm -rf "$work"
fi
[ "$(installed_version "$bin_dir/agy")" = "$ANTIGRAVITY_CLI_VERSION" ] || die "agy is not at the pinned version $ANTIGRAVITY_CLI_VERSION"
ln -sf "$bin_dir/agy" /home/node/.local/bin/agy
ln -sf "$bin_dir/agy" /usr/local/bin/agy

# These entrypoints and the repository hook are invoked only after the privilege drop.
install -d -m 0755 /opt/propr/entrypoints
for script in claude-entrypoint.sh codex-entrypoint.sh antigravity-entrypoint.sh opencode-entrypoint.sh vibe-entrypoint.sh pi-entrypoint.sh; do
    install -m 0755 "$source_dir/$script" "/opt/propr/entrypoints/$script"
done
for helper in pi-credentials.py oauth_refresh_policy.py privileged-post-task.sh task-file-transfer.py opencode-credentials.py; do
    install -m 0644 "$source_dir/$helper" "/opt/propr/$helper"
done
# The OpenCode stdin prompt runner and the Vibe prompt-file adapter, at the image's paths.
install -m 0755 "$source_dir/opencode-run.sh" /usr/local/bin/opencode-run
install -m 0755 "$source_dir/vibe-prompt-file-runner.py" /usr/local/bin/propr-vibe-prompt-file
install -m 0755 "$source_dir/gh-wrapper.sh" /usr/local/bin/gh-wrapper
install -m 0755 "$source_dir/sprites-launcher.py" /opt/propr/launcher.py
# Package and catalog stdio MCP servers run through the same bridge as in the Docker task image.
install -m 0644 "$source_dir/extension-stdio-bridge.mjs" /opt/propr/extension-stdio-bridge.mjs

# Refresh apt once for both Chromium and the ProPR MCP reverse forward.
install_chromium_dependencies
install_static_ffmpeg "$FFMPEG_STATIC_VERSION" "$FFMPEG_STATIC_RELEASE" "$FFMPEG_STATIC_ARCHIVE" "$FFMPEG_STATIC_SHA256"
report_visual_preview_tools
install_forward_sshd
disable_system_sshd
ensure_forward_user
install -m 0755 "$source_dir/sprites-mcp-forward.sh" /opt/propr/mcp-forward.sh
configure_agent_git node /home/node
