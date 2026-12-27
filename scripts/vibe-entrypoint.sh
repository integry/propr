#!/bin/bash
# Entrypoint script for Mistral Vibe CLI execution container
# Handles initialization and executes Vibe CLI with proper security
# NOTE: Diagnostic output goes to stderr to avoid polluting Vibe JSON output.

set -e

SOURCE_VIBE_HOME="${VIBE_SOURCE_HOME:-/home/node/.vibe}"
RUNTIME_VIBE_HOME="${VIBE_RUNTIME_HOME:-/tmp/propr-vibe-home}"
VIBE_READ_ONLY_CONFIG="${VIBE_READ_ONLY_CONFIG:-0}"
export HOME="$RUNTIME_VIBE_HOME"
export VIBE_HOME="$RUNTIME_VIBE_HOME"
# User configs written by Vibe carry an absolute host session_logging.save_dir
# (e.g. /home/<user>/.vibe/logs/session) that does not exist in the container,
# so Vibe exits before running. Vibe's env layer (VIBE_ prefix, __ nesting)
# outranks config.toml, so pin session logs inside the runtime home.
export VIBE_SESSION_LOGGING__SAVE_DIR="$RUNTIME_VIBE_HOME/logs/session"
# Vibe 3.2 defaults to OIDC sign-in, which ignores MISTRAL_API_KEY and cannot
# finish headless. ProPR's stored credentials are API keys.
export VIBE_CLI_OIDC_ENABLED="${VIBE_CLI_OIDC_ENABLED:-0}"
# Keep successful headless exits from leaving background processes running.
export VIBE_HEADLESS_KEEP_PROCESSES=false
# Vibe 3.2.3's built-in web_search runs without asking; ProPR keeps it off by
# default (appended to any config.toml disabled_tools). Set the variable to
# override, e.g. `[]` to turn web search on.
export VIBE_DISABLED_TOOLS="${VIBE_DISABLED_TOOLS-[\"web_search\"]}"

copy_vibe_home() {
    mkdir -p "$RUNTIME_VIBE_HOME"
    if [ -d "$SOURCE_VIBE_HOME" ] && [ "$SOURCE_VIBE_HOME" != "$RUNTIME_VIBE_HOME" ]; then
        if [ "$VIBE_READ_ONLY_CONFIG" = "1" ] && [ -f "$SOURCE_VIBE_HOME/config.toml" ]; then
            cp "$SOURCE_VIBE_HOME/config.toml" "$RUNTIME_VIBE_HOME/config.toml" 2>/dev/null || true
            echo "Copied read-only Vibe config for analysis mode" >&2
        elif [ "$VIBE_READ_ONLY_CONFIG" != "1" ]; then
            cp -a "$SOURCE_VIBE_HOME"/. "$RUNTIME_VIBE_HOME"/ 2>/dev/null || true
        fi
    fi
    normalize_vibe_config_paths
    configure_exclusive_mcp
    configure_repository_scout
    configure_tool_permissions
    ensure_runtime_dirs
}

# Extension runs (PROPR_EXTENSION_EXCLUSIVE_MCP=1) get only the run's MCP
# servers from VIBE_MCP_SERVERS. Vibe union-merges mcp_servers by name with
# config.toml, so drop them from the runtime copy (the mounted source is never
# touched). When the run limits skills through VIBE_ENABLED_SKILLS, also drop
# the config's enabled_skills, which Vibe would concatenate with it. Mistral
# cloud connectors would add tools too, so turn them off. Fails closed.
strip_vibe_config_keys() {
    "${PROPR_VIBE_PYTHON:-/opt/uv/tools/mistral-vibe/bin/python}" -I - "$@" <<'PY'
import sys, tomllib, tomli_w
path, keys = sys.argv[1], sys.argv[2:]
with open(path, 'rb') as handle:
    config = tomllib.load(handle)
for key in keys:
    config.pop(key, None)
with open(path, 'wb') as handle:
    tomli_w.dump(config, handle)
PY
}

configure_exclusive_mcp() {
    if [ "${PROPR_EXTENSION_EXCLUSIVE_MCP:-0}" != "1" ]; then
        return
    fi
    export VIBE_ENABLE_CONNECTORS=false
    if [ -z "${VIBE_MCP_SERVERS:-}" ]; then
        export VIBE_MCP_SERVERS='[]'
    fi
    local config_file="$RUNTIME_VIBE_HOME/config.toml"
    if [ ! -f "$config_file" ]; then
        return
    fi
    local keys=(mcp_servers)
    if [ -n "${VIBE_ENABLED_SKILLS:-}" ]; then
        keys+=(enabled_skills)
    fi
    if ! strip_vibe_config_keys "$config_file" "${keys[@]}"; then
        echo "Could not remove ambient MCP servers from the Vibe config for this extension run" >&2
        exit 1
    fi
    echo "Using only this run's MCP servers" >&2
}

configure_repository_scout() {
    if [ "${PROPR_REPOSITORY_INSPECTION:-0}" != "1" ]; then
        return
    fi
    if [ -z "${PROPR_REPOSITORY_SCOUT_VIBE_CONFIG:-}" ]; then
        echo "Repository scout Vibe config is missing" >&2
        exit 2
    fi

    mkdir -p "$RUNTIME_VIBE_HOME"
    touch "$RUNTIME_VIBE_HOME/config.toml"
    printf '\n%s\n' "$PROPR_REPOSITORY_SCOUT_VIBE_CONFIG" >> "$RUNTIME_VIBE_HOME/config.toml"
    echo "Configured confined repository scout MCP tools" >&2
}

normalize_vibe_config_paths() {
    local config_file="$RUNTIME_VIBE_HOME/config.toml"
    if [ ! -f "$config_file" ]; then
        return
    fi

    local escaped_source escaped_runtime
    escaped_source="$(printf '%s\n' "$SOURCE_VIBE_HOME" | sed 's/[\/&]/\\&/g')"
    escaped_runtime="$(printf '%s\n' "$RUNTIME_VIBE_HOME" | sed 's/[\/&]/\\&/g')"
    sed -i "s/$escaped_source/$escaped_runtime/g" "$config_file" 2>/dev/null || true
    sed -i "s/\/root\/\.vibe/$escaped_runtime/g" "$config_file" 2>/dev/null || true
}

configure_tool_permissions() {
    if [ "$VIBE_READ_ONLY_CONFIG" = "1" ]; then
        return
    fi

    export VIBE_BYPASS_TOOL_PERMISSIONS=true
    echo "Enabled non-interactive Vibe tool execution" >&2
}

ensure_runtime_dirs() {
    for dir in logs sessions skills; do
        if [ ! -d "$RUNTIME_VIBE_HOME/$dir" ]; then
            echo "Creating missing directory: $RUNTIME_VIBE_HOME/$dir" >&2
            mkdir -p "$RUNTIME_VIBE_HOME/$dir" 2>/dev/null || echo "Could not create $dir (permission issue)" >&2
        fi
    done
    chown -R node:node "$RUNTIME_VIBE_HOME" 2>/dev/null || true
    chmod -R u+rw "$RUNTIME_VIBE_HOME" 2>/dev/null || true
}

configure_active_model() {
    if [ -z "${VIBE_ACTIVE_MODEL:-}" ]; then
        return
    fi

    if [ "$VIBE_READ_ONLY_CONFIG" = "1" ] && [ -f "$RUNTIME_VIBE_HOME/config.toml" ]; then
        echo "Skipping Vibe active model config mutation in read-only analysis mode" >&2
        return
    fi

    mkdir -p "$RUNTIME_VIBE_HOME"
    touch "$RUNTIME_VIBE_HOME/config.toml"
    escaped_model="$(toml_escape_string "$VIBE_ACTIVE_MODEL")"
    active_model_line="active_model = \"${escaped_model}\""
    if grep -q '^[[:space:]]*active_model[[:space:]]*=' "$RUNTIME_VIBE_HOME/config.toml"; then
        replace_active_model_line "$RUNTIME_VIBE_HOME/config.toml" "$active_model_line"
    else
        printf '\n%s\n' "$active_model_line" >> "$RUNTIME_VIBE_HOME/config.toml"
    fi
    chown node:node "$RUNTIME_VIBE_HOME/config.toml" 2>/dev/null || true
    echo "Configured Vibe active model override" >&2
}

toml_escape_string() {
    local value="$1"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//$'\r'/\\r}"
    value="${value//$'\n'/\\n}"
    printf '%s' "$value"
}

replace_active_model_line() {
    local config_file="$1"
    local replacement="$2"
    local tmp_file
    local replaced=false
    tmp_file="$(mktemp)"

    while IFS= read -r line || [ -n "$line" ]; do
        if [ "$replaced" = false ] && printf '%s\n' "$line" | grep -q '^[[:space:]]*active_model[[:space:]]*='; then
            printf '%s\n' "$replacement" >> "$tmp_file"
            replaced=true
        else
            printf '%s\n' "$line" >> "$tmp_file"
        fi
    done < "$config_file"

    mv "$tmp_file" "$config_file"
}

load_vibe_env_file() {
    local env_file="$1"
    if [ ! -f "$env_file" ]; then
        return
    fi
    if [ ! -r "$env_file" ]; then
        echo "Vibe .env file is not readable: $env_file" >&2
        return
    fi

    while IFS='=' read -r key value || [ -n "$key" ]; do
        key="${key#"${key%%[![:space:]]*}"}"
        key="${key%"${key##*[![:space:]]}"}"
        case "$key" in
            ''|\#*) continue ;;
        esac
        if ! printf '%s\n' "$key" | grep -Eq '^[A-Za-z_][A-Za-z0-9_]*$'; then
            echo "Skipping invalid Vibe .env key: $key" >&2
            continue
        fi
        if [ "${PROPR_REPOSITORY_INSPECTION:-0}" = "1" ]; then
            normalized_key="${key^^}"
            case "$normalized_key" in
                GH_*|GITHUB_*) continue ;;
            esac
        fi
        if [ -n "${!key:-}" ]; then
            continue
        fi
        value="${value#"${value%%[![:space:]]*}"}"
        value="${value%"${value##*[![:space:]]}"}"
        case "$value" in
            \"*\") value="${value#\"}"; value="${value%\"}" ;;
            \'*\') value="${value#\'}"; value="${value%\'}" ;;
        esac
        export "$key=$value"
    done < "$env_file"
    echo "Loaded Vibe .env defaults from $env_file" >&2
}

load_vibe_env_defaults() {
    load_vibe_env_file "$SOURCE_VIBE_HOME/.env"
    if [ "$SOURCE_VIBE_HOME" != "$RUNTIME_VIBE_HOME" ]; then
        load_vibe_env_file "$RUNTIME_VIBE_HOME/.env"
    fi
}

format_command_for_log() {
    if [ $# -eq 0 ]; then
        return
    fi

    local executable="$1"
    shift
    local redacted=()
    local redact_next=false
    for arg in "$@"; do
        if [ "$redact_next" = true ]; then
            redacted+=("<redacted>")
            redact_next=false
            continue
        fi
        case "$arg" in
            -p|--prompt)
                redacted+=("$arg")
                redact_next=true
                ;;
            -p=*|--prompt=*)
                redacted+=("${arg%%=*}=<redacted>")
                ;;
            *)
                redacted+=("$arg")
                ;;
        esac
    done
    echo "$executable ${redacted[*]}" >&2
}

expand_vibe_prompt_file_args() {
    EXPANDED_VIBE_ARGS=()
    VIBE_PROMPT_FILE_TO_INJECT=""
    if [ $# -eq 0 ] || [ "$1" != "vibe" ]; then
        EXPANDED_VIBE_ARGS=("$@")
        return
    fi

    # Current Vibe reads the mounted file natively. Older pinned versions
    # need the Python adapter to keep prompt contents out of argv.
    if vibe --help 2>/dev/null | grep -q -- '--prompt-file'; then
        EXPANDED_VIBE_ARGS=("$@")
        return
    fi

    EXPANDED_VIBE_ARGS=("propr-vibe-prompt-file")
    shift
    while [ $# -gt 0 ]; do
        case "$1" in
            --prompt-file)
                if [ $# -lt 2 ]; then
                    echo "Missing value for --prompt-file" >&2
                    exit 2
                fi
                if [ ! -f "$2" ]; then
                    echo "Prompt file not found: $2" >&2
                    exit 2
                fi
                VIBE_PROMPT_FILE_TO_INJECT="$2"
                shift 2
                ;;
            --prompt-file=*)
                prompt_file="${1#--prompt-file=}"
                if [ ! -f "$prompt_file" ]; then
                    echo "Prompt file not found: $prompt_file" >&2
                    exit 2
                fi
                VIBE_PROMPT_FILE_TO_INJECT="$prompt_file"
                shift
                ;;
            *)
                EXPANDED_VIBE_ARGS+=("$1")
                shift
                ;;
        esac
    done

    if [ -z "$VIBE_PROMPT_FILE_TO_INJECT" ]; then
        EXPANDED_VIBE_ARGS=("vibe" "${EXPANDED_VIBE_ARGS[@]:1}")
    fi
}

if [ -z "$GH_TOKEN" ]; then
    echo "Warning: GH_TOKEN environment variable not set" >&2
    echo "GitHub operations may fail" >&2
else
    echo "GitHub token detected (using environment variable)" >&2
    echo "GitHub CLI will use GH_TOKEN environment variable for authentication" >&2
fi

if [ -d "$SOURCE_VIBE_HOME" ]; then
    echo "Vibe config directory mounted" >&2

    copy_vibe_home
    configure_active_model
    load_vibe_env_defaults

    ensure_runtime_dirs
else
    echo "WARNING: Vibe config directory not mounted at $SOURCE_VIBE_HOME" >&2
    copy_vibe_home
    configure_active_model
    load_vibe_env_defaults
    ensure_runtime_dirs
fi

if [ ! -f "$RUNTIME_VIBE_HOME/config.toml" ]; then
    echo "Warning: Vibe config.toml not found" >&2
    echo "Ensure Vibe config directory is properly mounted, or set MISTRAL_API_KEY" >&2
    echo "Expected path: $RUNTIME_VIBE_HOME/config.toml" >&2
else
    echo "Vibe configuration found" >&2
fi

git config --global --add safe.directory '*' 2>/dev/null || echo "Git safe directory config already set" >&2

if [ -x "/usr/local/bin/gh-wrapper" ]; then
    echo "Setting up GitHub CLI wrapper to filter operational comments" >&2
    mkdir -p /home/node/bin
    if [ ! /home/node/bin/gh -ef /usr/local/bin/gh-wrapper ]; then
        ln -sf /usr/local/bin/gh-wrapper /home/node/bin/gh
    fi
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

if [ $# -gt 0 ]; then
    # When the first argument is a flag (starts with -), prepend 'vibe' so callers
    # can pass only CLI flags after the Docker image without duplicating the binary name.
    case "$1" in
        -*) set -- vibe "$@" ;;
    esac
    expand_vibe_prompt_file_args "$@"
    set -- "${EXPANDED_VIBE_ARGS[@]}"
    echo -n "Executing command: " >&2
    format_command_for_log "$@"
    if [ "$(id -u)" = "0" ]; then
        cd /home/node/workspace
        if [ "$VIBE_READ_ONLY_CONFIG" = "1" ]; then
            echo "Running Vibe as root in read-only analysis sandbox" >&2
            if [ -n "$VIBE_PROMPT_FILE_TO_INJECT" ]; then
                exec env HOME="$RUNTIME_VIBE_HOME" VIBE_HOME="$RUNTIME_VIBE_HOME" PROPR_VIBE_PROMPT_FILE="$VIBE_PROMPT_FILE_TO_INJECT" "$@"
            fi
            exec env HOME="$RUNTIME_VIBE_HOME" VIBE_HOME="$RUNTIME_VIBE_HOME" "$@"
        fi
        # Root wrote the runtime home's .gitconfig (HOME points there) after
        # ensure_runtime_dirs; hand the whole runtime home, including the copied
        # .vibe store and Vibe's export dir, to the agent user before dropping.
        chown -R node:node "$RUNTIME_VIBE_HOME" 2>/dev/null || true
        chmod -R u+rwX "$RUNTIME_VIBE_HOME" 2>/dev/null || true
        echo "Switching to node user..." >&2
        if command -v su-exec >/dev/null 2>&1; then
            if [ -n "$VIBE_PROMPT_FILE_TO_INJECT" ]; then
                exec su-exec node env HOME="$RUNTIME_VIBE_HOME" USER=node LOGNAME=node VIBE_HOME="$RUNTIME_VIBE_HOME" PROPR_VIBE_PROMPT_FILE="$VIBE_PROMPT_FILE_TO_INJECT" "$@"
            fi
            exec su-exec node env HOME="$RUNTIME_VIBE_HOME" USER=node LOGNAME=node VIBE_HOME="$RUNTIME_VIBE_HOME" "$@"
        fi
        if command -v sudo >/dev/null 2>&1; then
            if [ -n "$VIBE_PROMPT_FILE_TO_INJECT" ]; then
                exec sudo -E -u node env HOME="$RUNTIME_VIBE_HOME" VIBE_HOME="$RUNTIME_VIBE_HOME" PROPR_VIBE_PROMPT_FILE="$VIBE_PROMPT_FILE_TO_INJECT" "$@"
            fi
            exec sudo -E -u node env HOME="$RUNTIME_VIBE_HOME" VIBE_HOME="$RUNTIME_VIBE_HOME" "$@"
        fi
        echo "Cannot switch to node user: sudo or su-exec is required" >&2
        exit 127
    else
        if [ -n "$VIBE_PROMPT_FILE_TO_INJECT" ]; then
            exec env PROPR_VIBE_PROMPT_FILE="$VIBE_PROMPT_FILE_TO_INJECT" "$@"
        fi
        exec "$@"
    fi
else
    echo "No command provided, starting interactive shell" >&2
    exec /bin/bash
fi
