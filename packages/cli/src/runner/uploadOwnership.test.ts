import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTarArchive, extractTarFiles } from "@propr/shared";
import { AGENT_IMAGE_USER_ID, uploadArchiveEntries } from "./runner.js";

// A credential store staged into a run (OpenCode's at /home/node/.config/opencode)
// must be a directory the agent user can write in: Docker creates an upload's
// missing parents as root, and OpenCode then fails with EACCES creating its config.

const data = new TextEncoder().encode("{}");
const entries = uploadArchiveEntries([
  { path: "/home/node/.config/opencode/opencode.json", data, executable: false },
  { path: "/home/node/.config/opencode/auth.json", data, executable: false },
  { path: "/tmp/propr-prompt", data, executable: false },
  { path: "/home/node/bin/tool", data, executable: true },
], 1_700_000_000);

test("directories below the agent home leading to an upload are owned by the agent user", () => {
  const directories = entries.filter(entry => entry.directory);
  assert.deepEqual(directories.map(entry => entry.path), ["/home/node/.config", "/home/node/.config/opencode", "/home/node/bin"]);
  for (const entry of directories) {
    assert.equal(entry.uid, AGENT_IMAGE_USER_ID);
    assert.equal(entry.gid, AGENT_IMAGE_USER_ID);
    assert.equal(entry.mode, 0o700);
  }
  // Parents come before the files in them, so the extractor creates them with these owners.
  const firstFile = entries.findIndex(entry => !entry.directory);
  assert.ok(entries.slice(firstFile).every(entry => !entry.directory));
});

test("the home itself is left to the image, and the uploaded files stay root-owned and read-only", () => {
  assert.ok(!entries.some(entry => entry.path === "/home/node" || entry.path === "/home" || entry.path === "/tmp"));
  for (const file of entries.filter(entry => !entry.directory)) {
    assert.deepEqual([file.uid, file.gid], [0, 0], file.path);
    assert.equal(file.mode, file.path === "/home/node/bin/tool" ? 0o555 : 0o444, file.path);
  }
});

test("tar reads the directory entries as directories with their owner, and the files as before", () => {
  const archive = createTarArchive(entries);
  assert.deepEqual(extractTarFiles(archive).map(file => file.path).sort(),
    ["home/node/.config/opencode/auth.json", "home/node/.config/opencode/opencode.json", "home/node/bin/tool", "tmp/propr-prompt"]);
  const dir = mkdtempSync(join(tmpdir(), "propr-upload-tar-"));
  try {
    writeFileSync(join(dir, "a.tar"), archive);
    const listing = execFileSync("tar", ["--numeric-owner", "-tvf", join(dir, "a.tar")], { encoding: "utf8" });
    // GNU tar lists "mode uid/gid size …"; bsdtar (macOS) lists "mode links uid gid size …".
    assert.match(listing, /^drwx------ +(?:\d+ +)?1000(?:\/| +)1000 +0 .* home\/node\/\.config\/opencode\/?$/m);
    assert.match(listing, /^-r--r--r-- +(?:\d+ +)?0(?:\/| +)0 +2 .* home\/node\/\.config\/opencode\/auth\.json$/m);
    assert.match(listing, /^-r--r--r-- +(?:\d+ +)?0(?:\/| +)0 +2 .* tmp\/propr-prompt$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
