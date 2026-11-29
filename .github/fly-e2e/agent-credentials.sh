# Source this file. The smoke configures each agent the way an operator does: one file of the
# agent configuration's credential store, carried in FLY_E2E_APP_ENV as single-line base64 and
# installed into the agent's managed credential directory on the volume (see setup-fly.md).
# agent-credential-store.mjs locates that directory (PROPR_MANAGED_CREDENTIALS_DIR, else
# $DATA_DIR/agent-credentials, read from the app process because an SSH session lacks the app's env)
# for both the agent save and install-agent-credential.mjs. Vibe's store gets an absolute path there.
# The optional secret FLY_E2E_APP_ENV_EXTRA, in the same KEY=value line format, is appended to
# FLY_E2E_APP_ENV wherever the app env is used (app_env_with_extra), so keys such as VIBE_ENV_B64
# or OPENCODE_CONFIG_B64 can be added without rewriting the main secret. Its keys must not repeat
# the main secret's. Empty or unset, the app env is FLY_E2E_APP_ENV alone.
#
#   claude    CLAUDE_SETTINGS_B64   settings.json  (an `env` object with ANTHROPIC_API_KEY)
#   codex     CODEX_AUTH_B64        auth.json      (Codex's login, e.g. {"OPENAI_API_KEY": "..."})
#   vibe      VIBE_ENV_B64          .env           (MISTRAL_API_KEY=...)
#   opencode  OPENCODE_CONFIG_B64   opencode.json  (a provider with options.apiKey; set "model" too)
#   antigravity  ANTIGRAVITY_TOKEN_B64  antigravity-cli/antigravity-oauth-token
#   pi           PI_AUTH_B64            auth.json (Pi provider credentials)
#
# The run's agent and model come from the input; PROPR_E2E_<AGENT>_MODEL in the env file overrides
# the agent's default model (OpenCode's must name the configured provider, e.g. openrouter/...).

agent_credential_key() {
  case $1 in
    claude) echo CLAUDE_SETTINGS_B64 ;;
    codex) echo CODEX_AUTH_B64 ;;
    vibe) echo VIBE_ENV_B64 ;;
    opencode) echo OPENCODE_CONFIG_B64 ;;
    antigravity) echo ANTIGRAVITY_TOKEN_B64 ;;
    pi) echo PI_AUTH_B64 ;;
    *) return 1 ;;
  esac
}

agent_credential_file() {
  case $1 in
    claude) echo settings.json ;;
    codex) echo auth.json ;;
    vibe) echo .env ;;
    opencode) echo opencode.json ;;
    antigravity) echo antigravity-cli/antigravity-oauth-token ;;
    pi) echo auth.json ;;
    *) return 1 ;;
  esac
}

# Prints each credential value (12+ characters) in the decoded file $1, one per line: JSON string
# values under key-, token-, secret- or password-like names, and dotenv values. These are what
# must never appear in the worker log or an image.
agent_credential_values() {
  local file=$1
  if jq -e . "$file" > /dev/null 2>&1; then
    jq -r '.. | objects | to_entries[]
      | select(.key | test("(key|token|secret|password|access|refresh)$"; "i"))
      | .value | strings | select(length >= 12)' "$file"
  else
    sed -nE 's/^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*=//p' "$file" |
      sed -E "s/^[\"'](.*)[\"']\$/\\1/" | awk 'length >= 12'
  fi | sort -u
}

# Prints the app env: $APP_ENV, then $APP_ENV_EXTRA (FLY_E2E_APP_ENV_EXTRA) when it is set.
# Each value (4+ characters) in the extra secret is masked, and a key it repeats from $APP_ENV is an error.
app_env_with_extra() {
  printf '%s\n' "$APP_ENV"
  [[ -n ${APP_ENV_EXTRA//[[:space:]]/} ]] || return 0
  local line key value repeated=()
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key=${BASH_REMATCH[2]} value=${BASH_REMATCH[3]}
    (( ${#value} < 4 )) || echo "::add-mask::$value" >&2
    grep -qE "^[[:space:]]*(export[[:space:]]+)?${key}=" <<< "$APP_ENV" && repeated+=("$key")
  done <<< "$APP_ENV_EXTRA"
  if (( ${#repeated[@]} )); then
    echo "::error::FLY_E2E_APP_ENV_EXTRA repeats keys already in FLY_E2E_APP_ENV: ${repeated[*]}" >&2
    return 1
  fi
  printf '%s\n' "${APP_ENV_EXTRA//$'\r'/}"
}
