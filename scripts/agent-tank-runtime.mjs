/** Prepare private CLI state without giving providers write access to host credentials. */
import { copyFileSync, chmodSync, chownSync, lstatSync, readdirSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The remote probe (Sprites, Fly Machines) applies the same allowlists in
// packages/core/src/services/agentTankBundledConfig.ts; test/agentTankRemoteProbe.test.ts
// compares the two, so change both together.
export const PROVIDER_FILES = Object.freeze({
  claude: ['.credentials.json'],
  codex: ['auth.json'],
  grok: ['auth.json'],
  agy: ['antigravity-cli/antigravity-oauth-token', 'antigravity-cli/cache/onboarding.json'],
  opencode: ['auth.json'],
});
export const CLAUDE_PROFILE_KEYS = Object.freeze(['hasCompletedOnboarding', 'lastOnboardingVersion', 'oauthAccount', 'userID']);
// Signed in but without this file, agy opens its first-run wizard (colour
// scheme, then Terms of Service and data use) instead of its prompt, and Agent
// Tank fails with "Timeout waiting for process to become ready". A managed
// login stores only the token, so when the store has no onboarding state the
// private copy gets this minimal one (`onboardingComplete` alone is enough).
export const AGY_ONBOARDING = Object.freeze({
  path: 'antigravity-cli/cache/onboarding.json',
  content: '{"onboardingComplete":true}',
});

export function prepareAgentTankRuntime(configFile, useClaudeToken = false) {
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  const root = mkdtempSync(join(dirname(configFile), 'runtime-'));
  chmodSync(root, 0o700);
  try {
    config.agents = config.agents.map((entry, index) => {
      const filenames = PROVIDER_FILES[entry.provider];
      if (!filenames) return entry;
      const home = join(root, String(index));
      mkdirSync(home, { mode: 0o700 });
      // A token-authenticated probe must not refresh another login in its disposable copy.
      for (const filename of entry.provider === 'claude' && useClaudeToken ? [] : filenames) {
        const source = join(entry.configPath, filename);
        if (existsSync(source)) {
          mkdirSync(dirname(join(home, filename)), { recursive: true, mode: 0o700 });
          copyFileSync(source, join(home, filename));
          chmodSync(join(home, filename), 0o600);
        }
      }
      if (entry.provider === 'agy' && existsSync(join(home, filenames[0])) && !existsSync(join(home, AGY_ONBOARDING.path))) {
        mkdirSync(dirname(join(home, AGY_ONBOARDING.path)), { recursive: true, mode: 0o700 });
        writeFileSync(join(home, AGY_ONBOARDING.path), AGY_ONBOARDING.content, { mode: 0o600 });
      }
      // Do not copy host sessions, SQLite databases, MCP servers, or plugins.
      // Codex creates its own SQLite state here; Claude can keep refreshed
      // credentials here. The --rm container owns and discards every write.
      if (entry.provider === 'claude') {
        config.claudeApi = true;
        const profilePath = join(entry.configPath, '.claude.json');
        if (existsSync(profilePath)) {
          const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
          const privateProfile = Object.fromEntries(CLAUDE_PROFILE_KEYS.filter(key => key in profile).map(key => [key, profile[key]]));
          writeFileSync(join(home, '.claude.json'), JSON.stringify(privateProfile), { mode: 0o600 });
        }
      }
      return { ...entry, configPath: home };
    });
    writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    chmodSync(configFile, 0o600);
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function readPastedClaudeOAuthToken(configFile) {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return undefined;
  try {
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    const claude = Array.isArray(config?.agents) ? config.agents.find(entry => entry?.provider === 'claude') : undefined;
    if (!claude || typeof claude.configPath !== 'string') return undefined;
    const settingsPath = join(claude.configPath, 'settings.json');
    const stat = lstatSync(settingsPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const token = settings?.env?.CLAUDE_CODE_OAUTH_TOKEN;
    return typeof token === 'string' && token.trim() ? token.trim() : undefined;
  } catch {
    return undefined;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const configFile = process.argv[2];
    const pastedClaudeToken = readPastedClaudeOAuthToken(configFile);
    if (process.env.PROPR_AGENT_TANK_REQUIRE_PASTED_TOKEN === '1' && !pastedClaudeToken) {
      throw new Error('Claude token changed after preflight');
    }
    const root = prepareAgentTankRuntime(configFile, Boolean(pastedClaudeToken || process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()));
    if (process.argv[3] === '--run') {
      // Root only copies the allowlisted files from read-only host mounts. All
      // provider processes run unprivileged against disposable private copies.
      const env = { ...process.env, HOME: '/home/node', USER: 'node', LOGNAME: 'node' };
      if (pastedClaudeToken && !env.CLAUDE_CODE_OAUTH_TOKEN) env.CLAUDE_CODE_OAUTH_TOKEN = pastedClaudeToken;
      const options = { stdio: 'inherit', env };
      if (process.getuid() === 0) {
        const own = path => {
          chownSync(path, 1000, 1000);
          for (const entry of readdirSync(path, { withFileTypes: true })) {
            const child = join(path, entry.name);
            if (entry.isDirectory()) own(child);
            else chownSync(child, 1000, 1000);
          }
        };
        own(root);
        chownSync(configFile, 1000, 1000);
        chownSync(dirname(configFile), 1000, 1000);

      }
      const command = process.getuid() === 0 ? ['gosu', 'node', 'agent-tank'] : ['agent-tank'];
      const result = spawnSync(command[0], [...command.slice(1), '--once', '--json', '--config', configFile], options);
      process.exitCode = result.status ?? 1;
    }
  } catch {
    // Never print credential contents or provider configuration on failure.
    console.error('Unable to prepare isolated Agent Tank runtime');
    process.exitCode = 1;
  }
}
