#!/bin/bash
# Entrypoint script for OpenCode CLI execution container.
# Diagnostic output goes to stderr to keep JSON stdout parseable.

set -euo pipefail

# Fixed PATH, absolute binaries and data-only task files for every root step
# after the task returns (see the file). Root-owned; sourced before the task.
. /opt/propr/privileged-post-task.sh

if [ -z "${GH_TOKEN:-}" ]; then
    echo "Warning: GH_TOKEN environment variable not set" >&2
else
    echo "GitHub token detected (using environment variable)" >&2
fi

opencode_config_dir="${OPENCODE_CONFIG_DIR:-${OPENCODE_CONFIG_PATH:-/home/node/.config/opencode}}"
xdg_data_home="${XDG_DATA_HOME:-/home/node/.local/share}"
xdg_state_home="${XDG_STATE_HOME:-/home/node/.local/state}"
opencode_data_dir="$xdg_data_home/opencode"
opencode_source_data="${PROPR_OPENCODE_SOURCE_DATA:-}"
opencode_ephemeral="${PROPR_EPHEMERAL_STATE:-0}"
opencode_credential_files=("auth.json" "account.json")
# The privileged writer always comes from the image; an override (used by the
# unprivileged tests) is honoured only when not running as root.
if [ "$EUID" = "0" ]; then
    opencode_credentials_helper=/opt/propr/opencode-credentials.py
else
    opencode_credentials_helper="${PROPR_OPENCODE_CREDENTIALS_HELPER:-/opt/propr/opencode-credentials.py}"
fi
opencode_write_back_timeout="${PROPR_CREDENTIAL_WRITE_BACK_TIMEOUT:-6}"
opencode_credential_max_bytes=1048576
# Write-back baselines of the copied credential files: the SHA-256 of the
# exact bytes imported for the run (or "absent"), taken with root's rights
# before the task and kept in this shell.
declare -A opencode_file_baselines=()
# The OpenCode 2 credential baseline, read with root's rights right after the
# import, before any node process runs (see below).
opencode_host_baseline=""

if [ "$opencode_ephemeral" = "1" ]; then
    mkdir -p "$opencode_data_dir"
    if [ -n "$opencode_source_data" ] && [ -d "$opencode_source_data" ]; then
        # Pin the host store (fd 9, never passed to a node process): the
        # baseline and the write-back of opencode.db and auth.json open plain
        # names under it, whatever the store's owner and mode.
        if ! { exec 9<"$opencode_source_data/"; }; then
            echo "Warning: could not open the OpenCode host data directory; refreshed credentials will not be written back" >&2
        fi
        # Each file is read once: the copy the run gets and its write-back
        # baseline come from the same bytes, so a host login while the
        # container starts cannot leave them apart.
        for credential_file in "${opencode_credential_files[@]}"; do
            if file_baseline="$(propr_import_task_file "$opencode_source_data" "$credential_file" "$opencode_credential_max_bytes" "$opencode_data_dir")"; then
                opencode_file_baselines[$credential_file]="$file_baseline"
            else
                echo "Warning: could not read the OpenCode host $credential_file; a refresh of it will not be written back" >&2
                if [ -f "$opencode_source_data/$credential_file" ]; then
                    cp -p "$opencode_source_data/$credential_file" "$opencode_data_dir/$credential_file"
                fi
            fi
        done
        # The OpenCode 2 baseline. A 1.x host's entries come from the
        # auth.json just imported (OpenCode imports that copy into the
        # disposable database), not from the host file a second time, so a
        # host login while OpenCode initializes is never mistaken for a
        # refresh. Read before node runs anything in the disposable directory.
        if ! opencode_host_baseline="$(/usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin /usr/bin/python3 -I -B "$opencode_credentials_helper" baseline "$opencode_data_dir")"; then
            opencode_host_baseline=""
        fi
    fi
    echo "Using disposable OpenCode data directory at $opencode_data_dir" >&2
fi

if [ -d "$opencode_config_dir" ]; then
    echo "OpenCode config directory available at $opencode_config_dir" >&2
    mkdir -p "$opencode_data_dir" "$xdg_state_home"
    if [ "$(id -u)" = "0" ]; then
        chown -R node:node "$xdg_data_home" "$xdg_state_home" 2>/dev/null || true
        chmod -R u+rwX "$xdg_data_home" "$xdg_state_home" 2>/dev/null || true
        if [ "${PROPR_MANAGED_CREDENTIALS:-}" = "1" ]; then
            # This directory belongs to this ProPR agent, so it is safe to
            # normalize ownership before dropping privileges to the node user.
            chown -R node:node "$opencode_config_dir" 2>/dev/null || true
            chmod -R u+rwX "$opencode_config_dir" 2>/dev/null || true
        else
            echo "Skipping OpenCode config ownership changes to avoid mutating host bind mounts" >&2
        fi
    fi
else
    echo "WARNING: OpenCode config directory not mounted at $opencode_config_dir" >&2
    mkdir -p "$opencode_config_dir" "$opencode_data_dir" "$xdg_state_home"
    if [ "$(id -u)" = "0" ]; then
        chown -R node:node "$opencode_config_dir" "$xdg_data_home" "$xdg_state_home" 2>/dev/null || true
        chmod -R u+rwX "$opencode_config_dir" "$xdg_data_home" "$xdg_state_home" 2>/dev/null || true
    fi
fi

# Extension runs (PROPR_OPENCODE_EXCLUSIVE_CONFIG=1) get only the run's MCP
# servers and skills from OPENCODE_CONFIG_CONTENT. OpenCode 2.x deep-merges its
# config sources, so an inline empty `mcp.servers` cannot remove the host's
# servers. Point OPENCODE_CONFIG_DIR at a disposable copy instead: the config
# documents lose `mcp` and `skills`, the skills folders are left out, and every
# other entry (agents, commands, plugins) links back to the mounted host dir,
# so the host's providers and settings still apply. The host dir is not changed.
# OPENCODE_CONFIG_PROJECT_DISABLE and OPENCODE_DISABLE_CLAUDE_CODE (set by the
# launcher) drop the workspace and ~/.claude sources.
prepare_exclusive_opencode_config() {
    local source_dir="$1"
    local runtime_dir="${PROPR_OPENCODE_EXCLUSIVE_CONFIG_DIR:-/tmp/propr-opencode-run-config}"
    rm -rf "$runtime_dir"
    mkdir -p "$runtime_dir"
    chmod 700 "$runtime_dir"
    if [ -d "$source_dir" ]; then
        local entry name
        for entry in "$source_dir"/* "$source_dir"/.[!.]*; do
            [ -e "$entry" ] || [ -L "$entry" ] || continue
            name="$(basename "$entry")"
            case "$name" in
                skills|skill|opencode.json|opencode.jsonc|config.json) ;;
                *) ln -s "$entry" "$runtime_dir/$name" ;;
            esac
        done
        local document
        for document in opencode.json opencode.jsonc config.json; do
            [ -f "$source_dir/$document" ] || continue
            if ! python3 - "$source_dir/$document" "$runtime_dir/$document" <<'PY'
import json
import sys


def scan_jsonc(text, handle):
    """Copy text, letting handle(text, i, out) consume tokens outside strings."""
    out, i, n, in_string = [], 0, len(text), False
    while i < n:
        c = text[i]
        if in_string:
            out.append(c)
            if c == '\\' and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if c == '"':
                in_string = False
            i += 1
        elif c == '"':
            in_string = True
            out.append(c)
            i += 1
        else:
            i = handle(text, i, out)
    return ''.join(out)


def drop_comment(text, i, out):
    if text.startswith('//', i):
        end = text.find('\n', i)
        return len(text) if end < 0 else end
    if text.startswith('/*', i):
        end = text.find('*/', i + 2)
        if end < 0:
            raise ValueError('unterminated comment')
        out.append(' ')
        return end + 2
    out.append(text[i])
    return i + 1


def drop_trailing_comma(text, i, out):
    if text[i] == ',':
        j = i + 1
        while j < len(text) and text[j] in ' \t\r\n':
            j += 1
        if j < len(text) and text[j] in '}]':
            return i + 1
    out.append(text[i])
    return i + 1


def strip_jsonc(text):
    """Remove // and /* */ comments, then trailing commas, outside strings.

    Comments go first so a comma followed by a comment and then `}` or `]`
    is still seen as trailing.
    """
    return scan_jsonc(scan_jsonc(text, drop_comment), drop_trailing_comma)


with open(sys.argv[1], encoding='utf-8') as handle:
    text = handle.read()
config = json.loads(strip_jsonc(text)) if text.strip() else {}
if not isinstance(config, dict):
    raise ValueError('config root is not an object')
config.pop('mcp', None)
config.pop('skills', None)
with open(sys.argv[2], 'w', encoding='utf-8') as handle:
    json.dump(config, handle)
PY
            then
                echo "Error: could not remove MCP servers and skills from OpenCode config $document for an extension run" >&2
                return 1
            fi
        done
    fi
    if [ "$(id -u)" = "0" ]; then
        chown -h -R node:node "$runtime_dir"
    fi
    export OPENCODE_CONFIG_DIR="$runtime_dir"
    echo "Using exclusive OpenCode config directory at $runtime_dir" >&2
}

if [ "${PROPR_OPENCODE_EXCLUSIVE_CONFIG:-0}" = "1" ]; then
    prepare_exclusive_opencode_config "$opencode_config_dir" || exit 1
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
    # su-exec and env both exec, so $! is the task itself.
    su-exec node env --default-signal=INT,QUIT HOME="$task_home" USER=node LOGNAME=node "$@" 0<&0 9<&- &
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

# Copy refreshed credentials from the disposable data dir back to the mounted
# host store. Runs once per task, after the task has exited (normally or after
# a forwarded stop signal), so a rotated OAuth token survives the container.
# Everything the task left behind is data: run only through
# run_privileged_post_task, and copy only with propr_copy_task_file_back.
#
# The host store may be a private directory of any UID (say 0700, owned by
# 1001), which node cannot traverse. So node only reads the disposable state,
# and the final write keeps the entrypoint's root rights: into the pinned
# directory, keeping each file's owner, group and mode, through a temporary
# file in the same directory (or, for opencode.db, one SQLite transaction in
# place). Nothing on the host is chowned. Every write is a compare-and-swap
# against the baseline taken before the run, so a host login wins.
write_back_credentials() {
    local credential_file status
    if [ -n "$opencode_source_data" ] && [ -d "$opencode_source_data" ]; then
        for credential_file in "${opencode_credential_files[@]}"; do
            # With the OpenCode 2 CLI, sync owns the credential write-back:
            # OpenCode 2 never updates auth.json, and copying the seeded file
            # back would undo a host login.
            if [ "${opencode2_cli:-0}" = "1" ] && [ "$credential_file" = "auth.json" ]; then
                continue
            fi
            if [ -z "${opencode_file_baselines[$credential_file]:-}" ]; then
                continue
            fi
            status=0
            propr_copy_task_file_back "$opencode_data_dir" "$credential_file" \
                "$opencode_source_data" "$credential_file" "$opencode_credential_max_bytes" 0600 \
                "--if-unchanged=${opencode_file_baselines[$credential_file]}" || status=$?
            if [ "$status" = "4" ]; then
                echo "OpenCode host $credential_file changed during the run (a new login on the host); keeping the host file" >&2
            elif [ "$status" != "0" ] && [ "$status" != "3" ]; then
                echo "Warning: could not sync refreshed OpenCode credential file $credential_file" >&2
            fi
        done
    fi

    if [ "${sync_database:-0}" = "1" ]; then
        # Bounded so a stopped container still exits before Docker's 10 s stop
        # timeout. The helper's writes are atomic (SQLite transaction, temp
        # file + rename), so an interrupted sync leaves the host store as it
        # was. node exports the disposable rows as data; the root-owned helper
        # in /opt/propr validates them against the baseline and writes only
        # into the pinned host directory (fd 9).
        if ! {
            printf '%s\n%s\n' "$opencode_baseline" "$opencode_imported"
            /usr/bin/timeout --kill-after=1 "$opencode_write_back_timeout" \
                "${propr_node_exec[@]}" /usr/bin/python3 -I -B "$opencode_credentials_helper" export "$runtime_db" 9<&-
        } | /usr/bin/timeout --kill-after=1 "$opencode_write_back_timeout" \
            /usr/bin/python3 -I -B "$opencode_credentials_helper" sync-from-stdin; then
            echo "Warning: could not write refreshed OpenCode credentials back to the host store" >&2
        fi
    fi
}

if [ $# -gt 0 ]; then
    echo "Executing command: $@" >&2
    if [ "$(id -u)" = "0" ] && [ "$opencode_ephemeral" = "1" ]; then
        echo "Switching to node user with disposable OpenCode state..." >&2
        cd /home/node/workspace
        source_db="$opencode_source_data/opencode.db"
        runtime_db="$opencode_data_dir/opencode.db"
        sync_database=0
        opencode2_cli=0
        opencode_baseline=""
        opencode_imported=""
        # Probe as node: OpenCode opens its log file even for --version, and a
        # root-owned log/ under the node-owned data dir breaks every later run.
        if [ -n "$opencode_source_data" ] && { [ -f "$source_db" ] || [ -f "$opencode_source_data/auth.json" ]; } && [[ "$(su-exec node env HOME=/home/node opencode --version 9<&-)" == "opencode v2."* ]]; then
            # Initialize the disposable schema (including v1 JSON migration)
            # before importing credentials. Keep the host session DB out of it.
            # seed classifies the host by schema: a 2.x DB is authoritative even
            # when empty; a 1.x host (only auth.json, no credential table, or a
            # 1.x schema) gets refreshes written back to auth.json by sync.
            su-exec node env HOME=/home/node opencode auth list --standalone >/dev/null 9<&-
            opencode2_cli=1
            # The baseline was read with root's rights (the store may be
            # private to another UID) and stays in this shell; node imports
            # it into the disposable database without seeing the host store.
            # seed reports the rows the run starts with (for a 1.x host, the
            # ones OpenCode just imported from auth.json); taken before the
            # task and kept here, so only those rows can refresh a host entry,
            # never a login the task adds for the same integration.
            opencode_baseline="$opencode_host_baseline"
            if [ "${opencode_baseline:0:1}" = "{" ] \
                && opencode_imported="$(printf '%s\n' "$opencode_baseline" | su-exec node python3 -I -B "$opencode_credentials_helper" seed "$runtime_db" 9<&-)" \
                && [ "${opencode_imported:0:1}" = "{" ]; then
                sync_database=1
            else
                opencode_baseline=""
                opencode_imported=""
                # Fail closed. Without a baseline (say the host opencode.db is
                # a symlink, which the helper refuses) or a seed, the host is
                # unclassified: an OpenCode 2 host's authoritative, possibly
                # empty credential table has not replaced what OpenCode just
                # imported from a leftover legacy auth.json, which OpenCode 2
                # logout leaves behind. Drop those credentials and their copy;
                # the run keeps only independently supplied authentication.
                # If they cannot be dropped, the task does not start.
                if ! su-exec node python3 -I -B "$opencode_credentials_helper" discard "$runtime_db" 9<&-; then
                    echo "Error: could not drop the OpenCode credentials imported for this run after the host credentials could not be recorded; not starting the task" >&2
                    exit 1
                fi
                echo "Warning: could not record the OpenCode host credentials; the run starts without stored OpenCode credentials (only environment or config authentication applies) and refreshed credentials will not be written back" >&2
            fi
        fi
        run_supervised_task /home/node "$@"
        # From here on the task has run: root steps follow privileged-post-task.sh.
        run_privileged_post_task write_back_credentials || true
        exit "$command_status"
    elif [ "$(id -u)" = "0" ]; then
        echo "Switching to node user..." >&2
        # No disposable state here: OpenCode works directly in the mounted
        # store, so there is nothing to write back and exec hands signals
        # straight to the agent.
        cd /home/node/workspace
        exec su-exec node env HOME=/home/node USER=node LOGNAME=node "$@" 9<&-
    elif [ "$opencode_ephemeral" = "1" ] && [ -n "$opencode_source_data" ] && [ -d "$opencode_source_data" ]; then
        # Remote runtimes (Fly Machines, Sprites) start the entrypoint as node.
        # Refreshed logins still go back to the per-run store copy, which the
        # runtime returns to the agent configuration's credential store.
        set +e
        "$@" 9<&-
        command_status=$?
        set -e

        write_back_credentials
        exit "$command_status"
    else
        exec "$@" 9<&-
    fi
else
    echo "No command provided, starting interactive shell" >&2
    exec /bin/bash 9<&-
fi
