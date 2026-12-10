/**
 * `propr init stack`
 *
 * Scaffolds a local control-plane stack root: copies .env from .env.example,
 * creates data/, logs/ and repos/, detects host agent-credential directories and
 * records them as HOST_*_DIR, and saves the stack root to the CLI config so the
 * other control-plane commands can find it.
 */

import { Command } from "commander";
import { randomBytes } from "node:crypto";
import { existsSync, chmodSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { ANTIGRAVITY_EXISTING_LOGIN_HINT, validateSessionSecret } from "@propr/shared";
import { createConfigManager } from "../config/index.js";
import {
  ensurePrivateDirectory,
  secureExistingPrivateFile,
  writePrivateFileAtomic,
} from "../utils/privateFilesystem.js";
import { getOrCreatePublicInstanceIdentity } from "../connectIdentity.js";

export function materializeSessionSecret(
  template: string,
  secret: string = randomBytes(32).toString("hex"),
): string {
  const validationError = validateSessionSecret(secret);
  if (validationError) throw new Error(`Cannot scaffold stack: ${validationError}`);
  const linePattern = /^SESSION_SECRET=.*$/m;
  if (!linePattern.test(template)) {
    throw new Error("Cannot scaffold stack: .env.example does not define SESSION_SECRET");
  }
  return template.replace(linePattern, `SESSION_SECRET=${secret}`);
}

/**
 * The repository template is intentionally development-oriented for source
 * checkouts. A stack created by the packaged CLI runs published images instead,
 * so materialize their runtime mode separately rather than changing the source
 * development template.
 */
export function materializePackagedRuntimeMode(template: string): string {
  const linePattern = /^NODE_ENV=.*$/m;
  if (!linePattern.test(template)) {
    throw new Error("Cannot scaffold stack: .env.example does not define NODE_ENV");
  }
  return template.replace(linePattern, "NODE_ENV=production");
}

export interface DetectedCred {
  envKey: string;
  path: string;
}

// Mirrors the launcher's HOST_VIBE_PROMPT_CACHE_DIR default in
// docker/launcher/orchestrator.mjs. Keep it per-user and private because prompt
// files can contain task/repository context.
function defaultVibePromptCacheDir(): string {
  return `/tmp/propr-vibe-prompts-${process.getuid?.() ?? "user"}`;
}

/**
 * Pre-create the host Vibe prompt-cache directory owned by the invoking user.
 *
 * Spawned Vibe agent containers bind-mount this path. If it does not exist when
 * Docker first mounts it, the daemon auto-creates it as root, leaving a
 * root-owned directory the user can no longer write to — which then trips
 * `validateEnv`'s writability check and blocks `propr start` on every
 * subsequent run. Creating it here (owned by the user, 0700) avoids that.
 *
 * Returns the directory if it was created, otherwise `undefined`. Safe to call
 * repeatedly: an existing directory (regardless of owner) is left untouched.
 */
export function ensureVibePromptCacheDir(cacheDir: string | undefined): string | undefined {
  if (!cacheDir) return undefined;
  // Skip container-only / Docker-special paths (a ':' would be a volume spec).
  if (!isAbsolute(cacheDir) || cacheDir.includes(":")) return undefined;
  if (existsSync(cacheDir)) return undefined;
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  try { chmodSync(cacheDir, 0o700); } catch { /* best-effort: keep prompt material private */ }
  return cacheDir;
}

let configuredStackTemplatePath: string | undefined;

/** Pin the packaged desktop to its checksum-covered setup template resource. */
export function configureStackTemplatePath(path: string | undefined): void {
  configuredStackTemplatePath = path;
}

/** Resolve the bundled .env.example, falling back to a repo checkout. */
function resolveEnvExample(): string | undefined {
  if (configuredStackTemplatePath && existsSync(configuredStackTemplatePath)) return configuredStackTemplatePath;
  const here = dirname(fileURLToPath(import.meta.url));
  // Bundled copy is renamed to avoid npm's .env* exclusion from tarballs.
  const bundled = join(here, "..", "assets", "env.example.txt");
  if (existsSync(bundled)) return bundled;
  const bundledLegacy = join(here, "..", "assets", ".env.example");
  if (existsSync(bundledLegacy)) return bundledLegacy;

  let dir = here;
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, ".env.example");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** Detect host agent-credential directories that exist on this machine. */
function detectCredentials(): DetectedCred[] {
  const home = homedir();
  const candidates: DetectedCred[] = [
    { envKey: "HOST_CLAUDE_DIR", path: join(home, ".claude") },
    { envKey: "HOST_CODEX_DIR", path: join(home, ".codex") },
    { envKey: "HOST_ANTIGRAVITY_DIR", path: join(home, ".gemini") },
    { envKey: "HOST_OPENCODE_XDG_DIR", path: join(home, ".config", "opencode") },
    { envKey: "HOST_OPENCODE_DATA_DIR", path: join(home, ".local", "share", "opencode") },
    { envKey: "HOST_VIBE_DIR", path: join(home, ".vibe") },
    { envKey: "HOST_GROK_DIR", path: join(home, ".grok") },
    { envKey: "HOST_PI_DIR", path: process.env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent") },
  ];
  // Only keep dirs that exist and are safe as Docker bind mounts (no ':').
  return candidates.filter((c) => existsSync(c.path) && !c.path.includes(":"));
}

export interface InitStackOptions {
  root?: string;
  force?: boolean;
}

export interface InitStackResult {
  rootDir: string;
  envCreated: boolean;
  envSkipped: boolean;
  envBackedUp: boolean;
  dirsCreated: string[];
  dirsSkipped: string[];
  detected: DetectedCred[];
  credentialsAppended: boolean;
  pendingCredentials: DetectedCred[];
  /** Upgrade guidance for a preserved environment that cannot be migrated safely. */
  runtimeModeWarning?: string;
}

export interface InitStackDependencies {
  persistStackRoot: (rootDir: string) => Promise<void>;
}

const defaultInitStackDependencies: InitStackDependencies = {
  persistStackRoot: async rootDir => {
    const configManager = await createConfigManager();
    await configManager.setStackRoot(rootDir);
  },
};

export async function scaffoldStack(
  options: InitStackOptions = {},
  dependencies: InitStackDependencies = defaultInitStackDependencies,
): Promise<InitStackResult> {
  const rootDir = resolve(options.root ?? process.cwd());
  const envPath = join(rootDir, ".env");
  const result: InitStackResult = {
    rootDir,
    envCreated: false,
    envSkipped: false,
    envBackedUp: false,
    dirsCreated: [],
    dirsSkipped: [],
    detected: [],
    credentialsAppended: false,
    pendingCredentials: [],
  };

  mkdirSync(rootDir, { recursive: true });

  // 1. data/logs/repos directories
  for (const sub of ["data", "logs", "repos"]) {
    const dir = join(rootDir, sub);
    const created = !existsSync(dir);
    await ensurePrivateDirectory(dir);
    (created ? result.dirsCreated : result.dirsSkipped).push(sub);
  }

  // The public installation identity belongs to the durable data boundary, not
  // .env or a tunnel credential. Re-scaffolding/upgrading preserves it; replacing
  // the stack data creates a fresh identity on the next initialization.
  // macOS commonly spells its temporary-directory ancestor as /var even
  // though the already-created root is canonically beneath /private/var.
  // Canonicalize the root, then append the literal data entry so the identity
  // layer still observes and rejects a symlink at data itself.
  const canonicalRootDir = realpathSync.native(rootDir);
  await getOrCreatePublicInstanceIdentity(join(canonicalRootDir, "data"));

  // 2. Load the environment content that will be used below.
  const envExists = existsSync(envPath);
  let envContent: string;
  let shouldWriteEnv = false;
  if (envExists && !options.force) {
    await secureExistingPrivateFile(envPath);
    envContent = readFileSync(envPath, "utf-8");
    result.envSkipped = true;
    const nodeEnv = envContent.match(/^\s*(?:export\s+)?NODE_ENV\s*=\s*([^#\r\n]*)/m)?.[1]
      ?.trim()
      .replace(/^["']|["']$/g, "");
    if (nodeEnv && nodeEnv.toLowerCase() !== "production") {
      result.runtimeModeWarning =
        `Existing .env sets NODE_ENV=${nodeEnv}. Packaged ProPR stacks require NODE_ENV=production. ` +
        "Review the setting and change it manually before starting; the existing .env was not modified.";
    }
  } else {
    const example = resolveEnvExample();
    if (!example) {
      throw new Error(
        "Could not locate .env.example. Run `npm run build` in packages/cli, or run from a ProPR source checkout."
      );
    }
    envContent = materializePackagedRuntimeMode(
      materializeSessionSecret(readFileSync(example, "utf-8")),
    );
    if (options.force && envExists) {
      await secureExistingPrivateFile(envPath);
      const bakPath = `${envPath}.bak`;
      await writePrivateFileAtomic(bakPath, readFileSync(envPath), { secureParent: false });
      result.envBackedUp = true;
    }
    shouldWriteEnv = true;
  }

  // 3. Detect credential dirs and include missing entries in newly generated
  //    content before publishing .env atomically.
  //    When the .env was pre-existing (not created this run) and --force was
  //    not given, collect but do NOT write — the caller should surface the
  //    suggestions without silently mutating a user-managed file.
  const detected = detectCredentials();
  const toAppend = detected.filter((c) => {
    const re = new RegExp(`^\\s*(export\\s+)?${c.envKey}\\s*=`, "m");
    return !re.test(envContent);
  });
  if (toAppend.length > 0 && !result.envSkipped) {
    const block =
      "\n# --- Host agent-credential directories (detected by `propr init stack`) ---\n" +
      toAppend.map((c) => `${c.envKey}=${c.path}`).join("\n") +
      "\n";
    envContent += block;
    result.credentialsAppended = true;
  } else {
    result.credentialsAppended = false;
  }
  result.detected = detected;
  result.pendingCredentials = toAppend;

  if (shouldWriteEnv) {
    await writePrivateFileAtomic(envPath, envContent, { secureParent: false });
    result.envCreated = true;
  }
  // 3b. When Vibe is in play, pre-create its prompt-cache dir so spawned Vibe
  //     agent containers can bind-mount a writable host directory. Creating it
  //     here (owned by the invoking user) avoids Docker auto-creating it as
  //     root. Defaults to a per-user /tmp/propr-vibe-prompts-$uid path
  //     (matching the launcher default); an explicit
  //     HOST_VIBE_PROMPT_CACHE_DIR is honored.
  const vibeConfigured =
    detected.some((c) => c.envKey === "HOST_VIBE_DIR") ||
    /^\s*(?:export\s+)?(?:HOST_VIBE_DIR|MISTRAL_API_KEY)\s*=\s*\S/m.test(envContent);
  if (vibeConfigured) {
    const match = envContent.match(/^\s*(?:export\s+)?HOST_VIBE_PROMPT_CACHE_DIR\s*=\s*(.+)\s*$/m);
    const configured = match?.[1]?.trim().replace(/^["']|["']$/g, "");
    const cacheDir = configured || defaultVibePromptCacheDir();
    const created = ensureVibePromptCacheDir(cacheDir);
    if (created) result.dirsCreated.push(created);
  }

  // 4. Persist the stack root so other commands can find it.
  await dependencies.persistStackRoot(rootDir);

  return result;
}

function displayResult(result: InitStackResult): void {
  console.log(`Initialized ProPR stack at: ${result.rootDir}`);
  if (result.dirsCreated.length > 0) {
    console.log(`Created directories: ${result.dirsCreated.join(", ")}`);
  }
  if (result.envCreated && result.envBackedUp) {
    console.log("Overwrote .env from .env.example (previous saved to .env.bak)");
  } else if (result.envCreated) {
    console.log("Created .env from .env.example");
  } else if (result.envSkipped) {
    console.log("Kept existing .env (use --force to overwrite)");
  }
  if (result.runtimeModeWarning) {
    console.warn(`Warning: ${result.runtimeModeWarning}`);
  }
  if (result.detected.length > 0) {
    console.log("");
    console.log("Detected agent credentials on this host:");
    for (const c of result.detected) {
      console.log(`  ${c.envKey}=${c.path}`);
    }
    if (result.detected.some((c) => c.envKey === "HOST_ANTIGRAVITY_DIR")) {
      console.log("");
      console.log(`Antigravity: ${ANTIGRAVITY_EXISTING_LOGIN_HINT}`);
    }
    if (!result.credentialsAppended && result.pendingCredentials.length > 0) {
      console.log("");
      console.log("The following credentials are not in .env yet. Add them manually or re-run with --force:");
      for (const c of result.pendingCredentials) {
        console.log(`  ${c.envKey}=${c.path}`);
      }
    }
  } else {
    console.log("");
    console.log("No agent credential directories detected (~/.claude, ~/.codex, ~/.gemini, ~/.config/opencode, ~/.vibe, ~/.pi/agent).");
    console.log("Log in with an agent CLI on this host, then re-run `propr init stack`.");
  }
  console.log("");
  console.log("Next steps:");
  console.log("  1. Review and edit .env (GitHub credentials, ports, etc.)");
  console.log("  2. propr check          # verify the environment");
  console.log("  3. propr start          # launch the stack");
}

/** Creates the `init stack` subcommand. */
export function createInitStackCommand(): Command {
  return new Command("stack")
    .description("Scaffold a local stack root (.env, data/, logs/, repos/) and detect agent credentials")
    .option("--root <dir>", "Stack root directory (default: current directory)")
    .option("-f, --force", "Overwrite an existing .env")
    .option("-j, --json", "Output result as JSON")
    .addHelpText("after", `
Examples:
  $ propr init stack
  $ propr init stack --root ~/propr
  $ propr init stack --force
`)
    .action(async (
      _options: { root?: string; force?: boolean; json?: boolean },
      command: Command,
    ) => {
      try {
        // `init` and its subcommands intentionally advertise the same common
        // options. Commander stores a duplicate option on the parent command,
        // even when it appears after the subcommand, so the child-only options
        // object can omit --json/--force. Resolve the complete command chain.
        const options = command.optsWithGlobals() as {
          root?: string;
          force?: boolean;
          json?: boolean;
        };
        const result = await scaffoldStack({ root: options.root, force: options.force });
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        displayResult(result);
      } catch (error) {
        console.error(`Error initializing stack: ${(error as Error).message}`);
        process.exit(1);
      }
    });
}
