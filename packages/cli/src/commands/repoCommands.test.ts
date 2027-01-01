import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRepoCommand } from "./repoCommands.js";
import type { MonitoredRepo } from "../api/repos.js";

const originalFetch = globalThis.fetch;
const originalConsoleLog = console.log;

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalConsoleLog;
});

async function runRepoWrite(
  args: string[],
  currentRepos: MonitoredRepo[]
): Promise<MonitoredRepo[]> {
  let postedRepos: MonitoredRepo[] | undefined;
  console.log = () => undefined;
  globalThis.fetch = (async (_input, init) => {
    if ((init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ repos_to_monitor: currentRepos }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    const body = JSON.parse(String(init?.body)) as { repos_to_monitor: MonitoredRepo[] };
    postedRepos = body.repos_to_monitor;
    return new Response(JSON.stringify({ success: true, repos_to_monitor: postedRepos }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  await createRepoCommand().parseAsync(args, { from: "user" });
  assert.ok(postedRepos, "expected repository configuration to be posted");
  return postedRepos;
}

test("repo add enables automatic CI follow-up only when requested", async () => {
  const existing: MonitoredRepo = {
    id: "repo-1",
    name: "integry/propr",
    enabled: true,
    autoFollowupOnFailedCi: true,
  };

  const enabled = await runRepoWrite(
    ["add", "integry/enabled", "--auto-ci-followup"],
    [existing]
  );
  assert.equal(enabled[0]?.autoFollowupOnFailedCi, true);
  assert.equal(enabled[1]?.autoFollowupOnFailedCi, true);

  const defaulted = await runRepoWrite(["add", "integry/defaulted"], [existing]);
  assert.equal(defaulted[0]?.autoFollowupOnFailedCi, true);
  assert.equal(defaulted[1]?.autoFollowupOnFailedCi, false);
});

test("repo toggle accepts positive and negative automatic CI follow-up flags", async () => {
  const other: MonitoredRepo = {
    id: "repo-2",
    name: "integry/other",
    enabled: true,
    autoFollowupOnFailedCi: true,
  };

  const enabled = await runRepoWrite(
    ["toggle", "integry/propr", "--auto-ci-followup"],
    [
      { id: "repo-1", name: "integry/propr", enabled: false, autoFollowupOnFailedCi: false },
      other,
    ]
  );
  assert.deepEqual(enabled[0], {
    id: "repo-1",
    name: "integry/propr",
    enabled: false,
    autoFollowupOnFailedCi: true,
  });
  assert.equal(enabled[1]?.autoFollowupOnFailedCi, true);

  const disabled = await runRepoWrite(
    ["toggle", "integry/propr", "--no-auto-ci-followup"],
    enabled
  );
  assert.equal(disabled[0]?.autoFollowupOnFailedCi, false);
  assert.equal(disabled[0]?.enabled, false);
  assert.equal(disabled[1]?.autoFollowupOnFailedCi, true);
});

test("repo add and toggle configure visual preview policy", async () => {
  const added = await runRepoWrite(
    ["add", "integry/previewed", "--visual-previews", "--preview-types", "image,video", "--preview-instructions", "Show desktop and mobile."],
    []
  );
  assert.deepEqual(added[0]?.visualPreview, {
    enabled: true,
    types: ["image", "video"],
    instructions: "Show desktop and mobile."
  });

  const disabled = await runRepoWrite(
    ["toggle", "integry/previewed", "--no-visual-previews"],
    added
  );
  assert.deepEqual(disabled[0]?.visualPreview, {
    enabled: false,
    types: ["image", "video"],
    instructions: "Show desktop and mobile."
  });
});

test('repo commands save and preserve all attachment plan overrides', async () => {
  let repos = await runRepoWrite(['add', 'integry/previewed', '--visual-previews', '--github-attachment-plan', 'paid'], []);
  assert.equal(repos[0].visualPreview?.githubAttachmentPlan, 'paid');
  repos = await runRepoWrite(['toggle', 'integry/previewed', '--preview-instructions', 'Show mobile'], repos);
  assert.equal(repos[0].visualPreview?.githubAttachmentPlan, 'paid');
  for (const plan of ['free', 'auto']) {
    repos = await runRepoWrite(['toggle', 'integry/previewed', '--github-attachment-plan', plan], repos);
    assert.equal(repos[0].visualPreview?.githubAttachmentPlan, plan);
    assert.equal(repos[0].visualPreview?.instructions, 'Show mobile');
  }
});

test('repo list displays the override and unresolved conservative fallback', async () => {
  const output: string[] = [];
  console.log = (...values: unknown[]) => { output.push(values.join(' ')); };
  globalThis.fetch = async () => new Response(JSON.stringify({ repos_to_monitor: [{
    id: 'repo-1', name: 'integry/propr', enabled: true, autoFollowupOnFailedCi: false,
    visualPreview: { enabled: true, types: ['image', 'video'], githubAttachmentPlan: 'auto' },
  }] }), { headers: { 'content-type': 'application/json' } });
  await createRepoCommand().parseAsync(['list'], { from: 'user' });
  assert.match(output.join('\n'), /auto: Using the Free plan limits/);
  assert.match(output.join('\n'), /Images: 10 MiB; videos: 10 MiB/);
});

test("repo add and toggle configure repository notifications", async () => {
  const existing: MonitoredRepo = { id: "repo-1", name: "integry/propr", enabled: true, autoFollowupOnFailedCi: false };

  const defaulted = await runRepoWrite(["add", "integry/defaulted"], [existing]);
  assert.equal(defaulted[1]?.notificationsEnabled, undefined);

  const silenced = await runRepoWrite(["add", "integry/silenced", "--no-notifications"], [existing]);
  assert.equal(silenced[0]?.notificationsEnabled, undefined);
  assert.equal(silenced[1]?.notificationsEnabled, false);

  const toggledOff = await runRepoWrite(["toggle", "integry/propr", "--no-notifications"], [existing]);
  assert.equal(toggledOff[0]?.notificationsEnabled, false);
  assert.equal(toggledOff[0]?.enabled, true);

  const toggledOn = await runRepoWrite(["toggle", "integry/propr", "--notifications"], toggledOff);
  assert.equal(toggledOn[0]?.notificationsEnabled, true);

  const unrelated = await runRepoWrite(["toggle", "integry/propr", "--disable"], toggledOff);
  assert.equal(unrelated[0]?.notificationsEnabled, false);
});

test("repo add omits notifications without a flag so the server inherits a muted repository", async () => {
  const muted: MonitoredRepo = { id: "repo-1", name: "integry/propr", enabled: true, autoFollowupOnFailedCi: false, notificationsEnabled: false };

  const added = await runRepoWrite(["add", "integry/other", "--branch", "next"], [muted]);
  assert.equal(added[0]?.notificationsEnabled, false);
  assert.equal(added[1]?.baseBranch, "next");
  assert.equal("notificationsEnabled" in (added[1] ?? {}), false);
});

test("repo add and toggle set, keep and clear the merge-conflict auto-resolve override", async () => {
  const existing: MonitoredRepo = { id: "repo-1", name: "integry/propr", enabled: true, autoFollowupOnFailedCi: false };

  const inherited = await runRepoWrite(["add", "integry/inherit"], [existing]);
  assert.equal("autoResolveMergeConflicts" in (inherited[1] ?? {}), false);

  const added = await runRepoWrite(["add", "integry/on", "--auto-resolve-conflicts", "on"], [existing]);
  assert.equal(added[1]?.autoResolveMergeConflicts, true);

  const off = await runRepoWrite(["toggle", "integry/propr", "--auto-resolve-conflicts", "off"], [existing]);
  assert.equal(off[0]?.autoResolveMergeConflicts, false);

  const unrelated = await runRepoWrite(["toggle", "integry/propr", "--disable"], off);
  assert.equal(unrelated[0]?.autoResolveMergeConflicts, false);

  const cleared = await runRepoWrite(["toggle", "integry/propr", "--auto-resolve-conflicts", "inherit"], off);
  assert.equal(cleared[0]?.autoResolveMergeConflicts, null);
});

test("repo list shows the override or the inherited instance default", async () => {
  const output: string[] = [];
  console.log = (...values: unknown[]) => { output.push(values.join(" ")); };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = url.includes("/api/config/settings")
      ? { auto_resolve_merge_conflicts: true }
      : { repos_to_monitor: [
        { id: "repo-1", name: "integry/always", enabled: true, autoFollowupOnFailedCi: false, autoResolveMergeConflicts: false },
        { id: "repo-2", name: "integry/inherit", enabled: true, autoFollowupOnFailedCi: false },
      ] };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  await createRepoCommand().parseAsync(["list"], { from: "user" });

  const text = output.join("\n");
  assert.match(text, /Auto-resolve conflicts/);
  assert.match(text, /integry\/always.*\bOff\b/);
  assert.match(text, /integry\/inherit.*Inherit \(On\)/);
});

test("repo add sends an explicit inherit as null and omits the field when no flag is given", async () => {
  const existing: MonitoredRepo = { id: "repo-1", name: "integry/propr", enabled: true, autoFollowupOnFailedCi: false, autoResolveMergeConflicts: true };

  const inherited = await runRepoWrite(["add", "integry/other", "--auto-resolve-conflicts", "inherit"], [existing]);
  assert.equal("autoResolveMergeConflicts" in (inherited[1] ?? {}), true);
  assert.equal(inherited[1]?.autoResolveMergeConflicts, null);
  assert.equal(inherited[0]?.autoResolveMergeConflicts, true);

  const omitted = await runRepoWrite(["add", "integry/other"], [existing]);
  assert.equal("autoResolveMergeConflicts" in (omitted[1] ?? {}), false);
});

test("repo add, toggle and remove address a single branch without changing its sibling", async () => {
  const first: MonitoredRepo = { id: "tg", name: "acme/api", baseBranch: "prod-tg", enabled: true, autoFollowupOnFailedCi: false };
  const both = await runRepoWrite(["add", "ACME/API", "-b", "prod-goforex"], [first]);
  assert.deepEqual(both.map(r => [r.name, r.baseBranch]), [["acme/api", "prod-tg"], ["acme/api", "prod-goforex"]]);
  const changed = await runRepoWrite(["toggle", "acme/api", "-b", "prod-goforex", "--disable"], both);
  assert.deepEqual(changed.map(r => r.enabled), [true, false]);
  assert.deepEqual(await runRepoWrite(["remove", "acme/api", "-b", "prod-goforex"], changed), [first]);
});

test('repo add and toggle send the complete durable independent issue queue policy', async () => {
  const policy = { priorityLabels: ['p1', 'p2'], respectBlockedBy: true };
  const added = await runRepoWrite(['add', 'integry/queue', '--ordinary-issue-queue', JSON.stringify(policy)], []);
  assert.deepEqual(added[0]?.ordinaryIssueQueue, policy);
  const cleared = { priorityLabels: [], respectBlockedBy: false };
  const updated = await runRepoWrite(['toggle', 'integry/queue', '--ordinary-issue-queue', JSON.stringify(cleared)], added);
  assert.deepEqual(updated[0]?.ordinaryIssueQueue, cleared);
});
