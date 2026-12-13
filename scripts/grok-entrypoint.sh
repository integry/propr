#!/bin/bash
set -eu
if [ "$(/usr/bin/id -u)" = 0 ]; then
    export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    store=/home/node/.grok
    user=node
    if [ "${PROPR_GROK_STAGED_CREDENTIALS:-}" = 1 ] || [ "${PROPR_MANAGED_CREDENTIALS:-}" = 1 ]; then
        mkdir -p "$store"
        chown -h node:node "$store"
        for file in "$store/auth.json" "$store/config.toml"; do
            if [ -f "$file" ]; then chown -h node:node "$file"; fi
        done
    elif [ ! -d "$store" ]; then
        install -d -o node -g node "$store"
    elif [ "${1:-}" = grok ] && [ "${2:-}" = login ]; then
        owner=$(stat -c '%u:%g' "$store")
        if [ "${owner%%:*}" != 0 ]; then user=$owner; fi
    fi
    runtime_dir="${GROK_AGENT_HOST_RUNTIME_DIR:-/tmp/grok-runtime}"
    mkdir -p "$runtime_dir"
    chown -h "$user" "$runtime_dir" 2>/dev/null || chown -h node:node "$runtime_dir" 2>/dev/null || true
    exec gosu "$user" env HOME=/home/node GROK_AGENT_HOST_RUNTIME_DIR="$runtime_dir" "$@"
fi
export GROK_AGENT_HOST_RUNTIME_DIR="${GROK_AGENT_HOST_RUNTIME_DIR:-/tmp/grok-runtime}"
mkdir -p "$GROK_AGENT_HOST_RUNTIME_DIR" 2>/dev/null || true
exec "$@"
