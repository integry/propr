/**
 * Built-ins for the Pi version shipped by ProPR. Source:
 * @earendil-works/pi-coding-agent@1.10.0 dist/core/model-runtime.js (registry)
 * and dist/cli/auth-login.js (includes auth.oauth or auth.apiKey.login);
 * @earendil-works/pi-ai@1.10.0 dist/providers/all.js and its descriptors.
 * This is not a live inventory of a worker's extensions or custom CLI.
 */
export const PI_LOGIN_CATALOG_VERSION = '1.10.0';
export const PI_BUILT_IN_LOGIN_PROVIDERS = [
  ['amazon-bedrock', 'Amazon Bedrock', 'key'], ['ant-ling', 'Ant Ling', 'key'],
  ['anthropic', 'Anthropic', 'both'], ['azure', 'Azure', 'key'], ['baseten', 'Baseten', 'key'],
  ['cerebras', 'Cerebras', 'key'], ['cloudflare-ai-gateway', 'Cloudflare AI Gateway', 'key'],
  ['cloudflare-workers-ai', 'Cloudflare Workers AI', 'key'], ['deepseek', 'DeepSeek', 'key'],
  ['fireworks', 'Fireworks', 'key'], ['github-copilot', 'GitHub Copilot', 'both'],
  ['google', 'Google Gemini', 'key'], ['google-ai-ultra', 'Google AI Ultra plan', 'account'],
  ['google-vertex', 'Google Vertex AI', 'key'], ['groq', 'Groq', 'key'],
  ['huggingface', 'Hugging Face', 'key'], ['kimi-coding', 'Kimi For Coding', 'both'],
  ['meta', 'Meta', 'both'], ['minimax', 'MiniMax', 'key'], ['minimax-cn', 'MiniMax CN', 'key'],
  ['mistral', 'Mistral', 'key'], ['moonshotai', 'Moonshot AI', 'key'],
  ['moonshotai-cn', 'Moonshot AI CN', 'key'], ['nvidia', 'NVIDIA', 'key'],
  ['openai', 'OpenAI', 'both'], ['openai-codex', 'OpenAI (ChatGPT subscription)', 'account'],
  ['opencode', 'OpenCode Zen', 'key'], ['opencode-go', 'OpenCode Go', 'key'],
  ['openrouter', 'OpenRouter', 'both'], ['qwen-token-plan', 'Qwen Token Plan Team', 'key'],
  ['qwen-token-plan-cn', 'Qwen Token Plan Team CN', 'key'],
  ['qwen-token-plan-individual', 'Qwen Token Plan Individual', 'key'],
  ['qwen-token-plan-individual-cn', 'Qwen Token Plan Individual CN', 'key'],
  ['radius', 'Radius', 'both'], ['together', 'Together', 'key'], ['typesafe', 'TypeSafe', 'key'],
  ['vercel-ai-gateway', 'Vercel AI Gateway', 'key'], ['xai', 'xAI', 'both'],
  ['xiaomi', 'Xiaomi', 'key'], ['xiaomi-token-plan-ams', 'Xiaomi Token Plan AMS', 'key'],
  ['xiaomi-token-plan-cn', 'Xiaomi Token Plan CN', 'key'], ['xiaomi-token-plan-sgp', 'Xiaomi Token Plan SGP', 'key'],
  ['zai', 'Z.ai', 'key'], ['zai-coding-cn', 'Z.ai Coding CN', 'key'],
] as const;
