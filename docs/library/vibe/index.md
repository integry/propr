# ProPR Vibe Integration Notes

Vibe is Mistral's agentic coding assistant that brings Mistral models to your
terminal. Use it to write, refactor, and review code with full
project context.

> **Scope:** This file documents ProPR-specific integration behavior — how
> ProPR installs, configures, and invokes the Vibe CLI. It is **not**
> authoritative upstream documentation. Settings and config paths below were
> observed against `mistral-vibe==3.2.10` (the version pinned in
> `Dockerfile.agent`) and may differ in other releases. Always verify against
> your installed version with `vibe --help`.

> **Verified behavior:** Installation, setup, model selection, and
> programmatic output have been checked against the pinned version.
> Config file layout (`~/.vibe/`) and settings keys are inferred from observed
> CLI behavior and may differ across versions. See the [CLI reference](../vibe-cli.md) for prompt-file handling.

## Install

Install from PyPI with uv:

```bash
uv tool install --python 3.12 mistral-vibe==3.2.10
```

## Get started

- **[Quickstart](#quickstart):** Your first session with Vibe.
- **[Authentication](#authentication):** Setup instructions for API key
  configuration.
- **[Models](#models):** Available models and selection.
- **[Configuration](#configuration):** Customization and settings.

## Quickstart

After installing, run the interactive setup wizard:

```bash
vibe --setup
```

Or jump straight into a session:

```bash
vibe
```

Vibe 3.2 uses OIDC by default. ProPR sets `VIBE_CLI_OIDC_ENABLED=0` for headless runs using stored API keys. The entrypoint also sets `VIBE_HEADLESS_KEEP_PROCESSES=false` so Vibe terminates background processes on successful exit, even when the mounted configuration enables persistence.

## Authentication

### Set API Key

```bash
vibe --setup
```

You'll be prompted to enter your Mistral API key. Obtain one from
[console.mistral.ai](https://console.mistral.ai).

### Environment Variable

Alternatively, set the `MISTRAL_API_KEY` environment variable:

```bash
export MISTRAL_API_KEY=your-api-key-here
```

## Models

ProPR still requests Mistral Medium 3.5 by default. Vibe 3.2.10 uses it only if the account catalog includes it. Otherwise Vibe warns and falls back to Mistral Large 4.
ProPR supplies presets for Mistral-hosted GLM 5.4 and GLM 5.3.

| Model ID | Name | Context Window |
|----------|------|----------------|
| `mistral-medium-3.5` | Mistral Medium 3.5 | 256K |
| `zai-glm-5-4` | GLM 5.4 | 1M |
| `zai-glm-5-3` | GLM 5.3 (legacy) | 1M |

### Select a model

```bash
vibe
```

Use `/model` interactively, or set the active model in `~/.vibe/config.toml`:

```toml
active_model = "mistral-medium-3.5"
```

## Configuration

> **Note:** The directory layout and settings keys below are inferred from
> observed CLI behavior and may change between Vibe releases. Refer to the
> official Mistral Vibe documentation for the current contract.

Vibe configuration lives in `~/.vibe/`:

```
~/.vibe/
  config.toml        # Model preferences and defaults
  .env               # API key fallback when a system keyring is unavailable
  logs/              # Runtime logs
    session/unified/ # Vibe 3 session data
```

### Settings reference (inferred)

| Key | Default | Description |
|-----|---------|-------------|
| `active_model` | unpinned (Mistral Large 4) | Model alias for new sessions |
| `default_agent` | `default` | Agent profile |
| `default_approval_policy` | `accept-edits` | Tool approval policy |

## ProPR Integration

To add a Vibe agent to ProPR:

### Via the UI

1. Go to **AI Agents** page
2. Click **Add Agent**
3. Select **vibe** as the agent type
4. Choose models (defaults to all Vibe models)
5. Save

### Via the CLI

```bash
propr agent add my-vibe -t vibe -m mistral-medium-3.5 -d mistral-medium-3.5
```

### Docker Configuration

The default Docker image is `propr/agent:latest`. The container mounts
`~/.vibe` from the host for credential access.

### Environment Variables

When running inside a ProPR Docker container, ensure the following are available:

```bash
MISTRAL_API_KEY=your-api-key
```

Or mount the credentials directory:

```bash
docker run -e PROPR_AGENT_TYPE=vibe -v ~/.vibe:/home/node/.vibe propr/agent:latest
```


## Research and runtime verification (2026-12-16)

- ProPR pins [Mistral Vibe 3.2.10](https://pypi.org/project/mistral-vibe/3.2.10/). The image installs `tomli-w` explicitly so the extension entrypoint can edit the runtime configuration.
- Mistral lists [GLM 5.4](https://docs.mistral.ai/models/zai-glm-5-4) and [GLM 5.3](https://docs.mistral.ai/models/zai-glm-5-3) as generally available with 1M context. It [deprecated GLM 5.2](https://docs.mistral.ai/models/zai-glm-5-2) on September 29, 2026 and recommends GLM 5.3 as its replacement. ProPR follows that recommendation for saved selections and historical labels.
- ProPR supplies the selected GLM preset through Vibe's nested `VIBE_MODELS__<model-id>` environment setting and selects it with `VIBE_ACTIVE_MODEL`. Vibe merges it with the existing configuration. Execution and read-only analysis use the same mechanism; host configuration is not modified.
- Task execution consumes Vibe's JSON Lines stream. Analysis uses its JSON history array.
- `test/vibeAgent.test.ts` includes an optional contract check using the installed package, enabled by `PROPR_VIBE_PYTHON`. It verifies actual configuration resolution without inference calls. Live API inference requires an authorized Mistral account and is not covered by that offline check.
