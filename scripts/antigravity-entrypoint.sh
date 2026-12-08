#!/bin/bash
# Entrypoint script for Antigravity CLI execution container.
# Diagnostic output goes to stderr to avoid polluting streamed JSON responses.

set -e

# Fixed PATH, absolute binaries and data-only task files for every root step
# after the task returns (see the file). Root-owned; sourced before the task.
. /opt/propr/privileged-post-task.sh

if [ "${PROPR_GITHUB_ACCESS:-}" = "none" ]; then
    # Analysis and repository inspection runs get no GitHub token on purpose;
    # a warning here would be read as the cause when the agent itself fails.
    echo "GitHub token not provided to this run (not needed)" >&2
elif [ -z "$GH_TOKEN" ]; then
    echo "Warning: GH_TOKEN environment variable not set" >&2
    echo "GitHub operations may fail" >&2
else
    echo "GitHub token detected (using environment variable)" >&2
    echo "GitHub CLI will use GH_TOKEN environment variable for authentication" >&2
fi

# Kept in sync with ANTIGRAVITY_AGENT_START_MARKER in antigravityFailureDetail.ts.
ANTIGRAVITY_AGENT_START_MARKER="ProPR: starting the Antigravity CLI"

antigravity_runtime_home="/home/node"
antigravity_config_dir="/home/node/.gemini"
antigravity_source_config="${PROPR_ANTIGRAVITY_SOURCE_CONFIG:-}"
antigravity_ephemeral="${PROPR_EPHEMERAL_STATE:-0}"
antigravity_token_file="antigravity-cli/antigravity-oauth-token"
antigravity_state_files=(
    "$antigravity_token_file"
    "antigravity-cli/settings.json"
)
antigravity_state_max_bytes=1048576
antigravity_token_baseline=""

# Extension and ProPR MCP servers for this run. agy reads
# <HOME>/.gemini/config/mcp_config.json and does not expand ${VAR} in headers,
# so the worker passes a template that names each token variable and this
# writes the real header into the disposable runtime home only: owned by node,
# mode 0600, deleted after the run and never synced back to the host directory.
# Prints the token variable names, which the agent itself does not need.
write_antigravity_mcp_config() {
    node - "$1" "${PROPR_EXTENSION_EXCLUSIVE_MCP:-0}" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [target, exclusive] = process.argv.slice(2);
const fail = message => { process.stderr.write(`Antigravity MCP configuration refused: ${message}\n`); process.exit(2); };
let template;
try { template = JSON.parse(process.env.PROPR_ANTIGRAVITY_MCP_CONFIG || ''); } catch { fail('invalid template'); }
if (!template || typeof template.mcpServers !== 'object' || Array.isArray(template.mcpServers)) fail('invalid template');
const servers = {};
const tokenEnvs = [];
for (const [name, server] of Object.entries(template.mcpServers)) {
    if (!/^[A-Za-z0-9_-]+$/.test(name) || !server || typeof server !== 'object') fail('invalid server');
    if (typeof server.serverUrl === 'string') {
        if (!/^https?:\/\//.test(server.serverUrl)) fail(`server ${name} has an invalid URL`);
        const env = server.bearerTokenEnv;
        if (typeof env !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(env)) fail(`server ${name} has an invalid token variable`);
        const token = process.env[env];
        if (!token || /[\s"\\]/.test(token)) fail(`server ${name} has no usable run token`);
        servers[name] = { serverUrl: server.serverUrl, headers: { Authorization: `Bearer ${token}` } };
        tokenEnvs.push(env);
    } else if (typeof server.command === 'string' && Array.isArray(server.args) && server.args.every(a => typeof a === 'string')) {
        servers[name] = { command: server.command, args: server.args };
    } else fail(`server ${name} is invalid`);
}
// Exclusive runs replace any configuration already in the runtime home;
// other runs keep it, and the run's servers win on a name clash.
let existing = {};
if (exclusive !== '1') {
    try { existing = JSON.parse(fs.readFileSync(target, 'utf8')).mcpServers || {}; } catch { existing = {}; }
}
fs.mkdirSync(path.dirname(target), { recursive: true });
const temporary = `${target}.propr-tmp-${process.pid}`;
fs.writeFileSync(temporary, `${JSON.stringify({ mcpServers: { ...existing, ...servers } }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
fs.chmodSync(temporary, 0o600);
if (process.getuid && process.getuid() === 0) fs.chownSync(temporary, 1000, 1000);
fs.renameSync(temporary, target);
process.stdout.write(tokenEnvs.join(' '));
NODE
}

# A 401 makes agy fall back to OAuth discovery and wait until the run times
# out. Check each remote server with the run credential first and stop with a
# clear error instead. Other failures are left to agy, which reports them.
preflight_antigravity_mcp_servers() {
    node - "$1" <<'NODE'
const fs = require('node:fs');
const servers = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).mcpServers || {};
const initialize = { jsonrpc: '2.0', id: 'propr-preflight', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'propr-antigravity-preflight', version: '1' } } };
(async () => {
    for (const [name, server] of Object.entries(servers)) {
        if (typeof server.serverUrl !== 'string' || !server.headers) continue;
        try {
            const response = await fetch(server.serverUrl, { method: 'POST', headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(initialize), signal: AbortSignal.timeout(15000) });
            await response.arrayBuffer().catch(() => undefined);
            if (response.status === 401) {
                process.stderr.write(`PROPR_MCP_AUTH_FAILED: MCP server "${name}" refused the run credential (HTTP 401). Antigravity would fall back to OAuth discovery and wait until the run times out, so the run stops here.\n`);
                process.exit(3);
            }
        } catch {
            process.stderr.write(`Warning: could not check MCP server "${name}" before launch\n`);
        }
    }
})();
NODE
}

# Copy the run's staged skill bundles (<id>:<name> pairs) to
# <HOME>/.gemini/skills/<name>, where agy loads global skills. Exclusive runs
# start from an empty skills directory.
install_antigravity_skills() {
    local skills_dir="$1"
    local source_root="${PROPR_EXTENSION_SKILLS_ROOT:-/opt/propr/extensions}"
    local pair id name
    if [ "${PROPR_EXTENSION_EXCLUSIVE_MCP:-0}" = "1" ]; then
        rm -rf "$skills_dir"
    fi
    mkdir -p "$skills_dir"
    for pair in ${PROPR_ANTIGRAVITY_SKILLS:-}; do
        id="${pair%%:*}"
        name="${pair#*:}"
        if ! [[ "$id" =~ ^[A-Za-z0-9_-]+$ ]] || ! [[ "$name" =~ ^[a-z][a-z0-9-]{0,63}$ ]] || [ ! -f "$source_root/$id/SKILL.md" ]; then
            echo "Antigravity skill bundle unavailable: $pair" >&2
            return 1
        fi
        if [ -e "$skills_dir/$name" ]; then
            echo "Warning: skipping duplicate Antigravity skill name $name" >&2
            continue
        fi
        cp -R "$source_root/$id" "$skills_dir/$name"
    done
}

antigravity_mcp_config_path=""
antigravity_mcp_token_envs=""

if [ "$antigravity_ephemeral" = "1" ]; then
    antigravity_runtime_home="${PROPR_ANTIGRAVITY_RUNTIME_HOME:-/tmp/propr-antigravity-home}"
    antigravity_config_dir="$antigravity_runtime_home/.gemini"
    mkdir -p "$antigravity_config_dir"

    if [ -n "$antigravity_source_config" ] && [ -d "$antigravity_source_config" ]; then
        for relative_path in "${antigravity_state_files[@]}"; do
            source_path="$antigravity_source_config/$relative_path"
            runtime_path="$antigravity_config_dir/$relative_path"
            if [ "$relative_path" = "$antigravity_token_file" ]; then
                # The token's write-back baseline is the digest of exactly the
                # bytes imported (one read, with root's rights), kept in this
                # shell: the host store may be a private directory of another
                # UID, the task never sees the baseline, and a host login while
                # the container starts cannot leave baseline and copy apart.
                mkdir -p "$(dirname "$runtime_path")"
                if antigravity_token_baseline="$(propr_import_task_file "$antigravity_source_config" "$relative_path" "$antigravity_state_max_bytes" "$antigravity_config_dir")"; then
                    continue
                fi
                antigravity_token_baseline=""
                echo "Warning: could not read the Antigravity host token; a refresh made during this run will not be written back" >&2
            fi
            if [ -f "$source_path" ]; then
                mkdir -p "$(dirname "$runtime_path")"
                cp -p "$source_path" "$runtime_path"
            fi
        done
    fi

    if [ "${PROPR_REPOSITORY_INSPECTION:-0}" = "1" ]; then
        if [ -z "${PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_MCP_CONFIG:-}" ] || [ -z "${PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_PERMISSIONS:-}" ]; then
            echo "Repository scout Antigravity configuration is missing" >&2
            exit 2
        fi
        mkdir -p "$antigravity_config_dir/config" "$antigravity_config_dir/antigravity-cli"
        printf '%s\n' "$PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_MCP_CONFIG" > "$antigravity_config_dir/config/mcp_config.json"
        printf '%s\n' "$PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_PERMISSIONS" > "$antigravity_config_dir/antigravity-cli/settings.json"
        echo "Configured confined repository scout MCP permissions" >&2
    fi

    if [ -n "${PROPR_ANTIGRAVITY_MCP_CONFIG:-}" ] || [ -n "${PROPR_ANTIGRAVITY_SKILLS:-}" ]; then
        if [ "${PROPR_REPOSITORY_INSPECTION:-0}" = "1" ]; then
            echo "Antigravity run MCP servers are not available to repository inspection" >&2
            exit 2
        fi
        install_antigravity_skills "$antigravity_config_dir/skills" || exit 2
    fi

    if [ -n "${PROPR_ANTIGRAVITY_MCP_CONFIG:-}" ]; then
        antigravity_mcp_config_path="$antigravity_config_dir/config/mcp_config.json"
        # The runtime home is node's, so removal runs as node.
        trap 'run_privileged_post_task propr_as_node /bin/rm -f -- "$antigravity_mcp_config_path"' EXIT
        antigravity_mcp_token_envs=$(write_antigravity_mcp_config "$antigravity_mcp_config_path") || exit 2
        echo "Configured run MCP servers for Antigravity" >&2
    fi

    if [ "$(id -u)" = "0" ]; then
        chown -R node:node "$antigravity_runtime_home" 2>/dev/null || true
        # chown -R must not widen the config: it stays node-owned and 0600.
        if [ -n "$antigravity_mcp_config_path" ]; then
            chmod 600 "$antigravity_mcp_config_path"
        fi
    fi
    echo "Using disposable Antigravity runtime state" >&2
elif [ -n "${PROPR_ANTIGRAVITY_MCP_CONFIG:-}" ] || [ -n "${PROPR_ANTIGRAVITY_SKILLS:-}" ]; then
    echo "Antigravity run MCP servers require disposable runtime state" >&2
    exit 2
fi

prepare_antigravity_config_dir() {
    local config_dir="$1"
    local required="$2"

    if [ -d "$config_dir" ]; then
        echo "Antigravity config directory mounted at $config_dir" >&2
        echo "Contents of $config_dir:" >&2
        ls -la "$config_dir/" >&2

        for dir in tmp antigravity-cli/log antigravity-cli/cache config/projects; do
            if [ ! -d "$config_dir/$dir" ]; then
                echo "Creating missing directory: $config_dir/$dir" >&2
                mkdir -p "$config_dir/$dir" 2>/dev/null || echo "Could not create $dir (permission issue)" >&2
            fi
        done

        if [ "$(id -u)" = "0" ]; then
            echo "Fixing ownership of Antigravity config files in $config_dir..." >&2
            chown -R node:node "$config_dir" 2>/dev/null || echo "Could not change ownership" >&2
        fi
        return 0
    fi

    if [ "$required" = "1" ]; then
        echo "WARNING: Antigravity config directory not mounted at $config_dir" >&2
    fi
    return 1
}

prepare_antigravity_config_dir "$antigravity_config_dir" "1" || true
prepare_antigravity_config_dir "/home/node/.antigravity" "0" >/dev/null 2>&1 || true

if [ -d "$antigravity_config_dir" ]; then
    auth_files=$(find "$antigravity_config_dir" -maxdepth 3 -type f \( -iname '*auth*' -o -iname '*oauth*' -o -iname '*credential*' -o -iname '*token*' \) 2>/dev/null | head -n 1)
    if [ -n "$auth_files" ]; then
        echo "Antigravity authentication-related configuration found" >&2
    else
        echo "Warning: no obvious Antigravity authentication files found under /home/node/.gemini" >&2
        echo "Ensure the Antigravity config directory is properly mounted and initialized" >&2
        echo "agy stores its login in the OS keyring on desktops, which ProPR containers can't read. Sign in once with \`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy\`, or use ProPR's managed login." >&2
    fi
fi

git config --global --add safe.directory '*' 2>/dev/null || echo "Git safe directory config already set" >&2

if [ -x "/usr/local/bin/gh-wrapper" ]; then
    echo "Setting up GitHub CLI wrapper to filter operational comments" >&2
    mkdir -p /home/node/bin
    ln -sf /usr/local/bin/gh-wrapper /home/node/bin/gh
    export PATH="/home/node/bin:$PATH"
fi

if [ -d "/home/node/workspace" ]; then
    current_uid=$(id -u)
    if [ "$current_uid" = "1000" ]; then
        echo "Running as correct user (UID 1000)" >&2
        if [ -O "/home/node/workspace" ]; then
            echo "Workspace ownership is correct" >&2
        else
            echo "Warning: Workspace files not owned by container user" >&2
            echo "This may cause permission issues during execution" >&2
        fi
    else
        echo "Warning: Running as UID $current_uid instead of expected 1000" >&2
        echo "Skipping workspace chown to avoid mutating host bind-mount ownership" >&2
    fi
fi

# Run the task as a supervised background child instead of in the foreground.
# docker --init (tini) signals only this shell, so a foreground task would
# neither see `docker stop` (cancel, cost cap, watchdog, deadline) nor let the
# credential write-back after it run: the task would be SIGKILLed with the
# refreshed token still in the disposable state. TERM/INT/HUP are forwarded to
# the task, the shell waits until it has really exited, and the caller then
# writes back once, exactly as after a normal exit. Sets command_status (128+n
# after a forwarded signal, even if the task then exits 0).
# Without job control bash points a background command's stdin at /dev/null and
# ignores SIGINT/SIGQUIT in it, so stdin (the prompt) is passed explicitly and
# env restores default handling of those signals for the task.
supervised_task_pid=""
supervised_signal=""
forward_signal() {
    supervised_signal="$1"
    if [ -n "$supervised_task_pid" ]; then
        kill -s "$1" "$supervised_task_pid" 2>/dev/null || true
    fi
}
run_supervised_task() {
    local task_home="$1"
    shift
    trap 'forward_signal TERM' TERM
    trap 'forward_signal INT' INT
    trap 'forward_signal HUP' HUP
    set +e
    # Everything on stderr before this line is entrypoint and setup output; the
    # worker reads the provider's own failure from what follows it.
    echo "$ANTIGRAVITY_AGENT_START_MARKER" >&2
    # su-exec and env both exec, so $! is the task itself. The MCP tokens are
    # in the config file only; the agent process does not get them.
    if [ "$(id -u)" = "0" ]; then
        su-exec node env --default-signal=INT,QUIT "${antigravity_env_unset[@]}" HOME="$task_home" USER=node LOGNAME=node "$@" 0<&0 &
    else
        env --default-signal=INT,QUIT "${antigravity_env_unset[@]}" HOME="$task_home" "$@" 0<&0 &
    fi
    supervised_task_pid=$!
    # A signal that arrived before the PID was known.
    if [ -n "$supervised_signal" ]; then
        kill -s "$supervised_signal" "$supervised_task_pid" 2>/dev/null || true
    fi
    while :; do
        wait "$supervised_task_pid"
        command_status=$?
        # A trapped signal interrupts wait with 128+n while the task still runs.
        if [ "$command_status" -le 128 ] || [ -z "$supervised_signal" ]; then
            break
        fi
        if ! kill -0 "$supervised_task_pid" 2>/dev/null; then
            # Already reaped: bash keeps its status for one more wait.
            wait "$supervised_task_pid"
            local final_status=$?
            if [ "$final_status" -ne 127 ]; then command_status=$final_status; fi
            break
        fi
    done
    supervised_task_pid=""
    set -e
    # A task that exits cleanly after being told to stop still reports the stop.
    if [ -n "$supervised_signal" ] && [ "$command_status" -eq 0 ]; then
        command_status=$((128 + $(kill -l "$supervised_signal")))
    fi
    # Signals arriving from here on only record themselves: bash runs the trap
    # after the current foreground command, so the write-back finishes once
    # before the entrypoint exits with the task's status.
}

# Copy refreshed state (the rotating Google OAuth token in particular) from the
# disposable HOME back to the mounted host config, then export the transcript.
# Runs once per task, after the task has exited normally or after a forwarded
# stop signal, so a refreshed token does not disappear with the container.
# Everything the task left behind is data: run only through
# run_privileged_post_task, and copy only with propr_copy_task_file_back.
# The writer keeps the root rights of the entrypoint, so it reaches a private
# host store owned by any UID (a 0700 directory of UID 1001, say) and replaces
# the file through a temporary file in the same directory that carries the
# original owner, group and mode; nothing on the host is chowned recursively.
# The token is written only while the host file still matches the baseline
# taken before the run, so a host login during the run wins, and only when the
# change looks like a genuine OAuth refresh (new access_token, later expiry,
# refresh_token kept or rotated; see oauth_refresh_policy.py). Then only those
# token fields are merged into the host token.
antigravity_transcript_max_bytes=268435456
write_back_antigravity_state() {
    local relative_path status
    local -a compare
    if [ "${PROPR_REPOSITORY_INSPECTION:-0}" != "1" ] && [ -n "$antigravity_source_config" ] && [ -d "$antigravity_source_config" ]; then
        for relative_path in "${antigravity_state_files[@]}"; do
            compare=()
            if [ "$relative_path" = "$antigravity_token_file" ]; then
                if [ -z "$antigravity_token_baseline" ]; then
                    continue
                fi
                compare=("--if-unchanged=$antigravity_token_baseline" --oauth-refresh=antigravity)
            fi
            status=0
            propr_copy_task_file_back "$antigravity_config_dir" "$relative_path" \
                "$antigravity_source_config" "$relative_path" "$antigravity_state_max_bytes" 0600 --parents "${compare[@]}" || status=$?
            if [ "$status" = "4" ]; then
                echo "Antigravity host token changed during the run (a new login on the host); keeping the host token" >&2
            elif [ "$status" = "5" ]; then
                # The writer already warned with the failed rule.
                :
            elif [ "$status" != "0" ] && [ "$status" != "3" ]; then
                echo "Warning: could not sync refreshed Antigravity state file $relative_path" >&2
            fi
        done
    fi

    # The worker mounts a private read-write directory for the transcript;
    # export it before --rm discards the disposable runtime home. The copy
    # replaces rather than writes through anything the agent left there.
    if [ -n "${PROPR_ANTIGRAVITY_TRANSCRIPT_PATH:-}" ]; then
        status=0
        propr_copy_task_file_back "$antigravity_config_dir/antigravity-cli/brain" "match:.system_generated/logs/transcript.jsonl" \
            "${PROPR_ANTIGRAVITY_TRANSCRIPT_PATH%/*}" "${PROPR_ANTIGRAVITY_TRANSCRIPT_PATH##*/}" \
            "$antigravity_transcript_max_bytes" 0644 --parents --force-mode || status=$?
        if [ "$status" = "3" ]; then
            echo "Warning: no Antigravity transcript found to export" >&2
        elif [ "$status" != "0" ]; then
            echo "Warning: could not export transient Antigravity transcript" >&2
        fi
    fi
}

if [ $# -gt 0 ]; then
    echo "Executing command: $@" >&2
    if [ "$antigravity_ephemeral" = "1" ]; then
        if [ -n "$antigravity_mcp_config_path" ]; then
            preflight_antigravity_mcp_servers "$antigravity_mcp_config_path" || exit $?
        fi
        antigravity_env_unset=(-u PROPR_ANTIGRAVITY_MCP_CONFIG)
        for token_env in $antigravity_mcp_token_envs; do
            antigravity_env_unset+=(-u "$token_env")
        done
        if [ "$(id -u)" = "0" ] || [ -d /home/node/workspace ]; then
            cd /home/node/workspace
        fi
        if [ "$(id -u)" = "0" ]; then
            echo "Switching to node user with disposable Antigravity HOME..." >&2
        fi
        run_supervised_task "$antigravity_runtime_home" "$@"
        # From here on the task has run: root steps follow privileged-post-task.sh.
        if [ -n "$antigravity_mcp_config_path" ]; then
            run_privileged_post_task propr_as_node /bin/rm -f -- "$antigravity_mcp_config_path" || true
        fi
        run_privileged_post_task write_back_antigravity_state || true
        exit "$command_status"
    elif [ "$(id -u)" = "0" ]; then
        echo "Switching to node user..." >&2
        # Goal runs mount the host config as HOME/.gemini itself (no
        # PROPR_EPHEMERAL_STATE), so agy refreshes its token in place and
        # nothing needs writing back; exec hands signals straight to agy.
        cd /home/node/workspace
        echo "$ANTIGRAVITY_AGENT_START_MARKER" >&2
        exec su-exec node env HOME=/home/node USER=node LOGNAME=node "$@"
    else
        echo "$ANTIGRAVITY_AGENT_START_MARKER" >&2
        exec "$@"
    fi
else
    echo "No command provided, starting interactive shell" >&2
    exec /bin/bash
fi
