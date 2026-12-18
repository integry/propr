/**
 * `propr runner install`: a service definition that starts the joined runner
 * at boot and restarts it when it exits. On Linux a systemd unit; on macOS a
 * launchd user agent, since Docker Desktop runs in the user's session.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

/** Exit code of a runner the instance refused: the service manager does not restart it. */
export const RUNNER_REFUSED_EXIT_CODE = 78;

export const SYSTEMD_UNIT_NAME = "propr-runner.service";
export const LAUNCHD_LABEL = "dev.propr.runner";

export interface RunnerServiceDefinition {
  platform: "linux" | "darwin";
  path: string;
  content: string;
  /** Commands that enable and start the service. */
  activate: string[];
}

export interface RunnerServiceInput {
  platform: NodeJS.Platform;
  /** The program and arguments that start the runner (`node /path/to/propr runner run ...`). */
  command: string[];
  /** Environment for the runner (config directory, PATH with the Docker CLI). */
  environment: Record<string, string>;
  /** Linux: write a system unit (needs root) instead of a user unit. */
  system?: boolean;
  /** Linux system unit: the account it runs as. */
  user?: string;
  home?: string;
  path?: string;
}

function systemdQuote(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function systemdUnit(input: RunnerServiceInput): string {
  const environment = Object.entries(input.environment)
    .map(([name, value]) => `Environment=${systemdQuote(`${name}=${value}`)}`);
  return [
    "[Unit]",
    "Description=ProPR runner (dial-out to a ProPR instance)",
    "Documentation=https://propr.dev/docs/architecture/agent-runtime",
    "Wants=network-online.target",
    "After=network-online.target docker.service",
    "",
    "[Service]",
    "Type=simple",
    ...(input.system && input.user ? [`User=${input.user}`] : []),
    ...environment,
    `ExecStart=${input.command.map(systemdQuote).join(" ")}`,
    "Restart=on-failure",
    "RestartSec=10",
    // A refused runner (revoked, or another key) exits 78: restarting would not help.
    `RestartPreventExitStatus=${RUNNER_REFUSED_EXIT_CODE}`,
    // Runs survive a runner restart: the runner re-adopts its containers on start.
    "KillMode=process",
    "",
    "[Install]",
    `WantedBy=${input.system ? "multi-user.target" : "default.target"}`,
    "",
  ].join("\n");
}

export function launchdAgent(input: RunnerServiceInput, logDir: string): string {
  const strings = (values: string[]) => values.map(value => `    <string>${xmlEscape(value)}</string>`).join("\n");
  const environment = Object.entries(input.environment)
    .map(([name, value]) => `    <key>${xmlEscape(name)}</key>\n    <string>${xmlEscape(value)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings(input.command)}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(logDir, "propr-runner.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(logDir, "propr-runner.log"))}</string>
</dict>
</plist>
`;
}

/** The PATH a service runs the runner with: the Docker CLI is often outside the default service PATH on macOS. */
export function servicePath(platform: NodeJS.Platform, current: string | undefined): string {
  const extra = platform === "darwin"
    ? ["/usr/local/bin", "/opt/homebrew/bin", "/Applications/Docker.app/Contents/Resources/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    : ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
  const entries = [...(current ?? "").split(":").filter(Boolean), ...extra];
  return [...new Set(entries)].join(":");
}

/**
 * Writes a service definition atomically, readable by everyone (as service
 * managers expect). Missing parent directories are created with the default
 * permissions; an existing parent (`/etc/systemd/system`, `~/Library/LaunchAgents`,
 * or whatever `--output` names) keeps its permissions. The definition holds no
 * secret: the runner key stays in its owner-only config directory.
 */
export function writeServiceFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o644 });
    if (process.platform !== "win32") chmodSync(temporary, 0o644);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** The service definition for this platform, and where it goes. */
export function runnerServiceDefinition(input: RunnerServiceInput): RunnerServiceDefinition {
  const home = input.home ?? homedir();
  if (input.platform === "linux") {
    const path = input.path ?? (input.system ? join("/etc/systemd/system", SYSTEMD_UNIT_NAME) : join(home, ".config", "systemd", "user", SYSTEMD_UNIT_NAME));
    const user = input.system ? (input.user ?? userInfo().username) : undefined;
    return {
      platform: "linux",
      path,
      content: systemdUnit({ ...input, ...(user ? { user } : {}) }),
      activate: input.system
        ? ["sudo systemctl daemon-reload", `sudo systemctl enable --now ${SYSTEMD_UNIT_NAME}`]
        : [
          "systemctl --user daemon-reload",
          `systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`,
          // A user unit starts at boot, before anyone logs in, only with lingering on.
          `loginctl enable-linger ${userInfo().username}`,
        ],
    };
  }
  if (input.platform === "darwin") {
    const path = input.path ?? join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    // launchd restarts every unsuccessful exit and cannot exempt one exit code, so a refused
    // runner exits 0 under it instead of 78: KeepAlive/SuccessfulExit=false does not restart that.
    const command = [...input.command, "--refused-exit-code", "0"];
    return {
      platform: "darwin",
      path,
      content: launchdAgent({ ...input, command }, join(home, "Library", "Logs")),
      activate: [`launchctl bootstrap gui/$(id -u) ${path}`, `launchctl kickstart -k gui/$(id -u)/${LAUNCHD_LABEL}`],
    };
  }
  throw new Error(`propr runner install supports Linux (systemd) and macOS (launchd), not ${input.platform}`);
}

/** A local account a system unit runs as. */
export interface ServiceAccount { name: string; uid: number; home: string }

/** The account `name` from the system's user database (`getent passwd`, else /etc/passwd). */
export function lookupServiceAccount(name: string): ServiceAccount {
  if (!/^[a-z_][a-z0-9_.-]*\$?$/i.test(name)) throw new Error(`Invalid account name ${JSON.stringify(name)}`);
  let entry: string | undefined;
  try {
    entry = execFileSync("getent", ["passwd", name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n")[0];
  } catch {
    entry = readFileSync("/etc/passwd", "utf8").split("\n").find(line => line.split(":")[0] === name);
  }
  const fields = entry?.split(":") ?? [];
  const uid = Number(fields[2]);
  if (fields[0] !== name || !Number.isInteger(uid) || !fields[5]) throw new Error(`No local account ${name}; create it before installing a system unit for it`);
  return { name, uid, home: fields[5] };
}
