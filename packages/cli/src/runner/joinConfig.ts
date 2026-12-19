/**
 * What `propr runner join` stores: the runner's own Ed25519 key (generated on
 * first use, in a file only the owner can read), and the identity the
 * instance assigned at enrolment with the instance host key the runner pins.
 * No keychain is required: both files live in the runner's config directory
 * with owner-only permissions on Linux and macOS.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { opensshEd25519PrivateKeyBody, sshEd25519PublicBlob } from "@propr/shared";

export const RUNNER_CONFIG_VERSION = 1;
const KEY_FILE = "runner-key.pem";
const CONFIG_FILE = "config.json";
const STATUS_FILE = "status.json";

export interface RunnerJoinConfig {
  version: number;
  /** The instance base URL the runner dials (public API URL or the hosted UI tunnel). */
  instanceUrl: string;
  runnerId: string;
  /** The instance host key pinned at enrolment (Ed25519, SPKI PEM). */
  hostKey: string;
  hostKeyFingerprint: string;
  /** Identifies the instance in the runner's container labels and state directory. */
  instanceHash: string;
  publicKeyFingerprint: string;
  enrolledAt: string;
  /** The agent image by digest the instance named at enrolment; `join` probes it. */
  agentImage?: string;
  restrictedNetwork?: boolean;
}

/** The runner config directory: `PROPR_RUNNER_HOME`, else `~/.propr/runner`. */
export function runnerConfigDir(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.PROPR_RUNNER_HOME?.trim() || join(homedir(), ".propr", "runner");
}

export function runnerKeyPath(configDir: string): string { return join(configDir, KEY_FILE); }
export function runnerConfigPath(configDir: string): string { return join(configDir, CONFIG_FILE); }
export function runnerStatusPath(configDir: string): string { return join(configDir, STATUS_FILE); }

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
}

/** Writes a file readable and writable by its owner only, atomically. */
export function writePrivateFile(path: string, content: string): void {
  ensurePrivateDir(dirname(path));
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

/** Whether a file can be read by anyone but its owner. */
export function isGroupOrWorldAccessible(path: string): boolean {
  if (process.platform === "win32") return false;
  return (statSync(path).mode & 0o077) !== 0;
}

export function fingerprint(publicKey: KeyObject | string): string {
  const key = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
  const der = key.export({ type: "spki", format: "der" });
  return `SHA256:${createHash("sha256").update(der).digest("base64").replace(/=+$/, "")}`;
}

export interface RunnerKey {
  privateKey: KeyObject;
  publicKeyPem: string;
  fingerprint: string;
}

/** A disposable job needs no persistent key file. */
export function ephemeralRunnerKey(): RunnerKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKeyPem: String(publicKey.export({ type: "spki", format: "pem" })), fingerprint: fingerprint(publicKey) };
}

/** Stores `key` as this runner's key (owner-only), replacing any key file there. */
export function writeRunnerKey(configDir: string, key: RunnerKey): void {
  writePrivateFile(runnerKeyPath(configDir), String(key.privateKey.export({ type: "pkcs8", format: "pem" })));
}

/** Loads the runner key, creating it on first use. A key file others can read has its permissions narrowed. */
export function loadOrCreateRunnerKey(configDir: string): RunnerKey & { created: boolean } {
  const path = runnerKeyPath(configDir);
  let created = false;
  if (!existsSync(path)) {
    const pair = generateKeyPairSync("ed25519");
    writePrivateFile(path, String(pair.privateKey.export({ type: "pkcs8", format: "pem" })));
    created = true;
  } else if (isGroupOrWorldAccessible(path)) {
    chmodSync(path, 0o600);
  }
  const privateKey = createPrivateKey(readFileSync(path, "utf8"));
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error(`${path} is not an Ed25519 private key`);
  const publicKey = createPublicKey(privateKey);
  return {
    privateKey,
    publicKeyPem: String(publicKey.export({ type: "spki", format: "pem" })),
    fingerprint: fingerprint(publicKey),
    created,
  };
}

export function readRunnerConfig(configDir: string): RunnerJoinConfig | null {
  const path = runnerConfigPath(configDir);
  if (!existsSync(path)) return null;
  const value = JSON.parse(readFileSync(path, "utf8")) as Partial<RunnerJoinConfig>;
  if (typeof value.instanceUrl !== "string" || typeof value.runnerId !== "string" || typeof value.hostKey !== "string") {
    throw new Error(`${path} is not a runner config; remove it and join again`);
  }
  return value as RunnerJoinConfig;
}

export function writeRunnerConfig(configDir: string, config: RunnerJoinConfig): void {
  writePrivateFile(runnerConfigPath(configDir), `${JSON.stringify(config, null, 2)}\n`);
}

/** The instance base URL in canonical form: http(s), no trailing slash, query or fragment. */
export function normalizeInstanceUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error(`Not a URL: ${value}`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`The instance URL must be http or https: ${value}`);
  if (url.username || url.password) throw new Error("The instance URL must not carry credentials");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

/** A stable short identifier of an instance, from the host key it was pinned by. */
export function instanceHashFromHostKey(hostKeyFingerprint: string): string {
  return createHash("sha256").update(hostKeyFingerprint).digest("hex").slice(0, 16);
}

/** The runner's private key in the OpenSSH format the SSH client takes. */
export function opensshPrivateKeyText(privateKey: KeyObject): string {
  const jwk = privateKey.export({ format: "jwk" }) as { d?: string; x?: string };
  if (!jwk.d || !jwk.x) throw new Error("Not an Ed25519 private key");
  const body = Buffer.from(opensshEd25519PrivateKeyBody(
    Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url"), randomBytes(4).readUInt32BE(0),
  ));
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${(body.toString("base64").match(/.{1,70}/g) ?? []).join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

/** The SSH host key blob of the pinned instance key, which the SSH client compares the server's key with. */
export function pinnedHostKeyBlob(hostKeyPem: string): Buffer {
  const jwk = createPublicKey(hostKeyPem).export({ format: "jwk" }) as { x?: string; crv?: string };
  if (jwk.crv !== "Ed25519" || !jwk.x) throw new Error("The pinned instance host key is not an Ed25519 key");
  return Buffer.from(sshEd25519PublicBlob(Buffer.from(jwk.x, "base64url")));
}
