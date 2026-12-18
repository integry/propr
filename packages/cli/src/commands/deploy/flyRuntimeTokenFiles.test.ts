import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { resolveFlyRuntimeTokenFiles } from "./flyRuntimeTokenFiles.js";

test("runtime token files preserve a FlyV1 scheme, accept CRLF and support piped Sprites input", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "propr-fly-token-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "agent-token");
  await writeFile(file, "FlyV1 fixture-agent\r\n", { mode: 0o600 });
  const result = await resolveFlyRuntimeTokenFiles(
    { spritesTokenFile: "-", agentFlyTokenFile: file },
    Readable.from([Buffer.from("sprite-"), Buffer.from("fixture\n")]),
  );
  assert.deepEqual(result, { PROPR_SPRITES_TOKEN: "sprite-fixture", PROPR_FLY_API_TOKEN: "FlyV1 fixture-agent" });
});

test("stdin is opt-in and refutable flags are rejected without reading it", async () => {
  const tty = Object.assign(Readable.from([]), { isTTY: true });
  assert.deepEqual(await resolveFlyRuntimeTokenFiles({}, tty), {});
  await assert.rejects(resolveFlyRuntimeTokenFiles({ spritesTokenFile: "-" }, tty), /piped or redirected input/);
  await assert.rejects(resolveFlyRuntimeTokenFiles({ spritesTokenFile: "-", agentFlyTokenFile: "-" }, tty), /Only one runtime token/);
  await assert.rejects(resolveFlyRuntimeTokenFiles({ spritesTokenFile: "-", spritesToken: "fixture" }, tty), /Choose either --sprites-token-file or --sprites-token/);
  await assert.rejects(resolveFlyRuntimeTokenFiles({ agentFlyTokenFile: "-", agentFlyToken: "fixture" }, tty), /Choose either --agent-fly-token-file or --agent-fly-token/);
});

test("large or multiline input is refused without printing its bytes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "propr-fly-token-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "token");
  const marker = "fixture-never-print";
  for (const payload of [marker + "\nx\n", marker + "\r", marker + "\n\n", marker + "\x00", "", "🎉"]) {
    await writeFile(file, payload, { mode: 0o600 });
    await assert.rejects(resolveFlyRuntimeTokenFiles({ spritesTokenFile: file }), (err: Error) => {
      assert.match(err.message, /non-empty line/);
      assert.doesNotMatch(err.message, /fixture-never-print/);
      return true;
    });
  }
  await writeFile(file, Buffer.alloc(16 * 1024 + 1, 0x61), { mode: 0o600 });
  await assert.rejects(resolveFlyRuntimeTokenFiles({ spritesTokenFile: file }), /exceeds 16 KiB/);
  await assert.rejects(resolveFlyRuntimeTokenFiles({ spritesTokenFile: "-" }, Readable.from([Buffer.alloc(16 * 1024 + 1)])), /exceeds 16 KiB/);
});

test("unreadable paths, directories and shared files are not treated as token sources", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "propr-fly-token-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = "fixture-path-never-print";
  for (const source of [dir, join(dir, marker)]) {
    await assert.rejects(resolveFlyRuntimeTokenFiles({ spritesTokenFile: source }), (err: Error) => {
      assert.match(err.message, /readable regular file private to your account/);
      assert.equal(err.message.includes(dir), false);
      assert.equal(err.message.includes(marker), false);
      return true;
    });
  }
  if (process.platform !== "win32") {
    const file = join(dir, marker);
    await writeFile(file, "fixture", { mode: 0o600 });
    await chmod(file, 0o644);
    await assert.rejects(resolveFlyRuntimeTokenFiles({ agentFlyTokenFile: file }), /chmod 600/);
  }
});

test("a private POSIX token file must be owned by the CLI's effective user, including through a symlink", {
  skip: process.platform === "win32" || typeof process.geteuid !== "function",
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "propr-fly-token-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "synthetic-token");
  const link = join(dir, "token-link");
  await writeFile(file, "fixture-owner-only\n", { mode: 0o600 });
  await symlink(file, link);
  const { uid } = await stat(file);
  const posixProcess = process as NodeJS.Process & { geteuid: () => number };
  const effective = t.mock.method(posixProcess, "geteuid", () => uid);
  for (const source of [file, link]) {
    assert.deepEqual(await resolveFlyRuntimeTokenFiles({ spritesTokenFile: source }), { PROPR_SPRITES_TOKEN: "fixture-owner-only" });
  }
  effective.mock.mockImplementation(() => uid + 1);
  for (const source of [file, link]) {
    await assert.rejects(resolveFlyRuntimeTokenFiles({ spritesTokenFile: source }), /readable regular file private to your account/);
  }
  assert.deepEqual(await resolveFlyRuntimeTokenFiles({ spritesTokenFile: "-" }, Readable.from(["fixture-pipe"])),
    { PROPR_SPRITES_TOKEN: "fixture-pipe" });
});
