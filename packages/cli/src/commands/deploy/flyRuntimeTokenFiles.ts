import { constants, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { addAbortSignal, type Readable } from "node:stream";

const MAX_TOKEN_BYTES = 16 * 1024;
type TokenFlag = "--sprites-token-file" | "--agent-fly-token-file";

interface RuntimeTokenOptions {
  spritesToken?: string;
  spritesTokenFile?: string;
  agentFlyToken?: string;
  agentFlyTokenFile?: string;
}

interface TokenInput {
  source: string;
  flag: TokenFlag;
  name: "PROPR_SPRITES_TOKEN" | "PROPR_FLY_API_TOKEN";
}

function selectTokenInputs(options: RuntimeTokenOptions): TokenInput[] {
  const sources = [
    { source: options.spritesTokenFile, value: options.spritesToken, flag: "--sprites-token-file", direct: "--sprites-token", name: "PROPR_SPRITES_TOKEN" },
    { source: options.agentFlyTokenFile, value: options.agentFlyToken, flag: "--agent-fly-token-file", direct: "--agent-fly-token", name: "PROPR_FLY_API_TOKEN" },
  ] as const;
  const inputs: TokenInput[] = [];
  for (const { source, value, flag, direct, name } of sources) {
    if (source === undefined) continue;
    if (value !== undefined) throw new Error("Choose either " + flag + " or " + direct + ", not both.");
    if (!source) throw new Error(flag + " needs a private file or - for piped stdin.");
    inputs.push({ source, flag, name });
  }
  if (inputs.filter(input => input.source === "-").length > 1) {
    throw new Error("Only one runtime token can be read from stdin. Use a private file for the other token.");
  }
  return inputs;
}

function formatToken(bytes: Buffer, flag: TokenFlag): string {
  if (bytes.length > MAX_TOKEN_BYTES) throw new Error("Token input for " + flag + " exceeds 16 KiB.");
  const token = bytes.toString("utf8").replace(/\r?\n$/, "").replace(/^ +| +$/g, "");
  if (!token || Array.from(token).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) > 126)) {
    throw new Error("Token input for " + flag + " must contain one non-empty line of printable ASCII.");
  }
  return token;
}

function isPrivateTokenFile(stat: Stats): boolean {
  if (!stat.isFile()) return false;
  // Permissions alone do not prove ownership for a privileged POSIX CLI.
  return process.platform === "win32" || (stat.uid === process.geteuid?.() && (stat.mode & 0o077) === 0);
}

async function readPrivateTokenFile(source: string, buffer: Buffer): Promise<number> {
  // Opening nonblocking avoids waiting on a FIFO where the platform supports it.
  const file = await open(source, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    // A symlink does not change the opened target being checked and read.
    if (!isPrivateTokenFile(await file.stat())) throw new Error();
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await file.read(buffer, count, buffer.length - count, null);
      if (!bytesRead) break;
      count += bytesRead;
    }
    return count;
  } finally {
    await file.close();
  }
}

async function tokenFile(input: TokenInput): Promise<string> {
  const buffer = Buffer.alloc(MAX_TOKEN_BYTES + 1);
  try {
    let count: number;
    try {
      count = await readPrivateTokenFile(input.source, buffer);
    } catch {
      // Raw fs errors contain the source path, which can itself contain a secret.
      throw new Error("Could not read the token for " + input.flag + ". Use a readable regular file private to your account (chmod 600 on Unix).");
    }
    return formatToken(buffer.subarray(0, count), input.flag);
  } finally {
    buffer.fill(0);
  }
}

async function tokenFromStdin(input: TokenInput, stdin: Readable & { isTTY?: boolean }): Promise<string> {
  if (stdin.isTTY) throw new Error(input.flag + " - requires piped or redirected input, not a terminal.");
  const buffer = Buffer.alloc(MAX_TOKEN_BYTES + 1);
  let count = 0;
  try {
    try {
      for await (const chunk of addAbortSignal(AbortSignal.timeout(30_000), stdin)) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        if (count + bytes.length > MAX_TOKEN_BYTES) {
          count = MAX_TOKEN_BYTES + 1;
          break;
        }
        bytes.copy(buffer, count);
        count += bytes.length;
      }
    } catch {
      throw new Error("Could not read the token for " + input.flag + " from stdin.");
    }
    return formatToken(buffer.subarray(0, count), input.flag);
  } finally {
    buffer.fill(0);
  }
}

/** Opt-in secret input, separate from the control-plane Fly API credential. */
export async function resolveFlyRuntimeTokenFiles(
  options: RuntimeTokenOptions,
  stdin: Readable & { isTTY?: boolean } = process.stdin,
): Promise<Record<string, string>> {
  const inputs = selectTokenInputs(options);
  const tokens: Record<string, string> = {};
  for (const input of inputs) {
    tokens[input.name] = input.source === "-" ? await tokenFromStdin(input, stdin) : await tokenFile(input);
  }
  return tokens;
}
