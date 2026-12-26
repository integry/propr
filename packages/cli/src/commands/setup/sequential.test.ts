/**
 * Sequential fallback wizard tests. Run with:
 * `npx tsx --test src/commands/setup/sequential.test.ts` (from packages/cli).
 *
 * A scripted in-memory {@link SequentialIo} stands in for the terminal, so these
 * exercise the prompt mapping, the reporter, and a full engine run without a
 * TTY, readline, Docker, or the network.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSequentialPrompts,
  createReadlineIo,
  buildSequentialReporter,
  runSequentialSetup,
  SequentialSetupUnavailableError,
  type SequentialIo,
} from "./sequential.js";
import type { SetupActions } from "./engine.js";
import type { ChecksOutcome } from "../checkCommands.js";
import { DEFAULT_PROPR_GH_RELAY_URL, type GithubAuthModeResult } from "@propr/shared";
import { getStep } from "./state.js";
import type { SetupState } from "./types.js";

/**
 * A scripted I/O: every `ask` consumes the next queued answer; every printed
 * line and posed question is recorded for assertions. Running out of answers is
 * a test bug, so it throws loudly rather than hanging.
 */
function scriptedIo(answers: string[]): SequentialIo & { lines: string[]; questions: string[]; masked: string[] } {
  const queue = [...answers];
  const lines: string[] = [];
  const questions: string[] = [];
  const masked: string[] = [];
  return {
    lines,
    questions,
    masked,
    print(line = "") {
      lines.push(line);
    },
    async ask(question, opts) {
      questions.push(question);
      if (opts?.mask) masked.push(question);
      if (queue.length === 0) throw new Error(`scriptedIo ran out of answers at: ${question}`);
      return queue.shift()!;
    },
    close() {},
  };
}

// --- prompt primitives ------------------------------------------------------

test("confirm: blank entry takes the default, y/n override it", async () => {
  const io = scriptedIo([""]);
  const hooks = buildSequentialPrompts(io);
  assert.equal(await hooks.confirmStartStack!({ rootDir: "/s", alreadyRunning: false }), true);

  const ioNo = scriptedIo(["n"]);
  const hooksNo = buildSequentialPrompts(ioNo);
  assert.equal(await hooksNo.confirmStartStack!({ rootDir: "/s", alreadyRunning: false }), false);
});

test("confirm: an already-running stack is reused without prompting", async () => {
  const io = scriptedIo([]); // no answers needed
  const hooks = buildSequentialPrompts(io);
  assert.equal(await hooks.confirmStartStack!({ rootDir: "/s", alreadyRunning: true }), true);
  assert.equal(io.questions.length, 0, "no prompt when the stack already runs");
});

test("input: blank keeps the current root, a value replaces it", async () => {
  const io = scriptedIo([""]);
  const init = { rootDir: "/cur", envExists: true, dirs: { data: true, logs: true, repos: true }, initialized: false };
  const decision = await buildSequentialPrompts(io).resolveStackRoot!({ currentRoot: "/cur", init });
  assert.deepEqual(decision, { rootDir: "/cur", reinitialize: false });

  const io2 = scriptedIo(["/new"]);
  const decision2 = await buildSequentialPrompts(io2).resolveStackRoot!({ currentRoot: "/cur", init });
  assert.equal(decision2.rootDir, "/new");
});

test("select: numeric choice maps to the option value, blank to the default", async () => {
  const current: GithubAuthModeResult = { mode: "app", warnings: [] };

  // With an existing config, "Keep current configuration" leads and is the
  // blank-Enter default.
  const keep = await buildSequentialPrompts(scriptedIo([""])).configureGithubAuth!({ current });
  assert.deepEqual(keep, { keep: true }, "blank → default → keep current auth");

  // Options are keep(1), Token relay(2), Custom GitHub App(3); option 3 selects
  // the custom-app branch and collects its three inputs.
  const app = await buildSequentialPrompts(scriptedIo(["3", "2", "123", "/key.pem", "456"])).configureGithubAuth!({ current });
  assert.equal(app.mode, "app");
  assert.equal(app.vars?.GH_AUTH_MODE, "app");
  assert.equal(app.vars?.GH_APP_ID, "123");
});

test("select: Demo mode is no longer offered as an auth choice", async () => {
  const io = scriptedIo([""]);
  await buildSequentialPrompts(io).configureGithubAuth!({ current: { mode: "app", warnings: [] } });
  assert.doesNotMatch(io.lines.join("\n"), /demo/i, "the demo option is removed from the auth prompt");
});

test("select: on a fresh install ProPR Connect leads and no keep option is shown", async () => {
  // current.mode "none" → nothing to keep, so options are Token relay(1), Custom
  // GitHub App(2); option 1 is the relay branch. The relay branch now asks only
  // for the relay URL (default hosted) and signals enrollment — no token entry;
  // the engine mints the token from the stored login.
  const io = scriptedIo(["1", "https://relay.example"]);
  const decision = await buildSequentialPrompts(io).configureGithubAuth!({ current: { mode: "none", warnings: [] } });
  assert.equal(decision.mode, "relay");
  assert.equal(decision.enrollRelay?.relayUrl, "https://relay.example");
  assert.equal(decision.vars, undefined, "relay path no longer writes vars directly");
  assert.equal(io.masked.length, 0, "no secret is prompted in the relay path");
  assert.doesNotMatch(io.lines.join("\n"), /keep current/i, "no keep option without an existing config");
});

test("select: ProPR Connect accepts the hosted relay default on a blank URL", async () => {
  // Blank URL → the hosted ProPR relay default is used.
  const io = scriptedIo(["1", ""]);
  const decision = await buildSequentialPrompts(io).configureGithubAuth!({ current: { mode: "none", warnings: [] } });
  assert.equal(decision.mode, "relay");
  assert.match(decision.enrollRelay?.relayUrl ?? "", /^https?:\/\//, "falls back to the hosted relay URL");
});

test("select: an out-of-range number re-prompts until valid", async () => {
  // current.mode "none" → options Token relay(1), Custom GitHub App(2). Two
  // invalid choices, then option 2 (the custom App), then its three inputs.
  const io = scriptedIo(["9", "0", "2", "2", "123", "/key.pem", "456"]);
  const decision = await buildSequentialPrompts(io).configureGithubAuth!({ current: { mode: "none", warnings: [] } });
  assert.equal(decision.mode, "app", "option 2 is the custom GitHub App branch");
  assert.equal(decision.vars?.GH_APP_ID, "123");
  // The two invalid choices were re-prompted before the valid one was accepted.
  assert.ok(io.questions.length >= 6);
});

test("multiSelect: blank keeps detected defaults, numbers replace them, 'none' clears", async () => {
  const ctx = { available: ["claude", "codex", "vibe"], detected: ["claude"] };

  assert.deepEqual(await buildSequentialPrompts(scriptedIo([""])).selectAgents!(ctx), ["claude"]);
  assert.deepEqual(await buildSequentialPrompts(scriptedIo(["1,3"])).selectAgents!(ctx), ["claude", "vibe"]);
  assert.deepEqual(await buildSequentialPrompts(scriptedIo(["none"])).selectAgents!(ctx), []);
});

test("multiSelect: duplicate and reordered numbers de-dupe and keep option order", async () => {
  const ctx = { available: ["claude", "codex", "vibe"], detected: [] };
  assert.deepEqual(await buildSequentialPrompts(scriptedIo(["3,1,1"])).selectAgents!(ctx), ["claude", "vibe"]);
});

test("whitelist: demo mode skips the prompt, otherwise parses a comma list", async () => {
  const skipIo = scriptedIo([]);
  assert.equal(await buildSequentialPrompts(skipIo).configureWhitelist!({ current: [], demoMode: true }), null);
  assert.equal(skipIo.questions.length, 0);

  const io = scriptedIo([" alice, bob ,, carol "]);
  assert.deepEqual(await buildSequentialPrompts(io).configureWhitelist!({ current: ["x"], demoMode: false }), ["alice", "bob", "carol"]);
});

test('whitelist: "none" clears the list, blank re-affirms the current value', async () => {
  const cleared = await buildSequentialPrompts(scriptedIo(["none"])).configureWhitelist!({ current: ["alice"], demoMode: false });
  assert.deepEqual(cleared, [], '"none" empties the whitelist');

  // Blank falls back to the shown default (the current value), so the list is
  // preserved verbatim rather than cleared.
  const kept = await buildSequentialPrompts(scriptedIo([""])).configureWhitelist!({ current: ["alice"], demoMode: false });
  assert.deepEqual(kept, ["alice"], "blank keeps the current value");
});

test("intake: blank picks the recommended default mode", async () => {
  // Options are routing_websocket, polling, direct_webhook, keep — defaultMode
  // "routing_websocket" is option 1, so a blank answer selects it.
  const io = scriptedIo([""]);
  const decision = await buildSequentialPrompts(io).configureIntake!({
    authMode: "relay",
    defaultMode: "routing_websocket",
    currentMode: "routing_websocket",
  });
  assert.deepEqual(decision, { mode: "routing_websocket" });
  assert.match(io.lines.join("\n"), /docs\.propr\.dev/, "docs link is surfaced in the detail text");
});

test("intake: choosing direct webhooks requires a non-empty secret, re-asking on blank", async () => {
  // Choose option 3 (direct_webhook), enter a blank secret (rejected), then a real one.
  const io = scriptedIo(["3", "", "hook-secret"]);
  const decision = await buildSequentialPrompts(io).configureIntake!({
    authMode: "app",
    defaultMode: "polling",
    currentMode: "polling",
  });
  assert.deepEqual(decision, { mode: "direct_webhook", webhookSecret: "hook-secret" });
  assert.equal(io.masked.length, 2, "the secret prompt is masked, and was asked twice");
  assert.match(io.lines.join("\n"), /webhook secret is required/i);
});

test("intake: an option invalid for the auth mode is inactive and cannot be chosen", async () => {
  // With relay auth, direct webhooks (option 3) are unavailable. Choosing it is
  // rejected, then polling (option 2) is accepted.
  const io = scriptedIo(["3", "2"]);
  const decision = await buildSequentialPrompts(io).configureIntake!({
    authMode: "relay",
    defaultMode: "routing_websocket",
    currentMode: "routing_websocket",
  });
  assert.deepEqual(decision, { mode: "polling" });
  const out = io.lines.join("\n");
  assert.match(out, /unavailable/i, "the disabled option is labelled unavailable");
  assert.match(out, /not recommended for production/i, "polling carries its production caveat");
});

test("intake: keep leaves the current configuration untouched", async () => {
  // Option 4 is "keep".
  const io = scriptedIo(["4"]);
  const decision = await buildSequentialPrompts(io).configureIntake!({
    authMode: "none",
    defaultMode: "polling",
    currentMode: "direct_webhook",
  });
  assert.deepEqual(decision, { keep: true });
});

test("intake: a defaultMode of keep makes a blank answer keep the current config", async () => {
  // On a re-run the engine passes defaultMode "keep" when .env already records an
  // intake decision, so a blank Enter must not rewrite a working config.
  const io = scriptedIo([""]);
  const decision = await buildSequentialPrompts(io).configureIntake!({
    authMode: "app",
    defaultMode: "keep",
    currentMode: "direct_webhook",
  });
  assert.deepEqual(decision, { keep: true });
});

test("selectAgents: an empty option list returns [] without prompting", async () => {
  const io = scriptedIo([]); // no answers — must not pose a prompt
  assert.deepEqual(await buildSequentialPrompts(io).selectAgents!({ available: [], detected: [] }), []);
  assert.equal(io.questions.length, 0, "no prompt when there is nothing to choose");
});

test("addRepository: declining returns null, accepting collects owner/repo", async () => {
  assert.equal(await buildSequentialPrompts(scriptedIo(["n"])).addRepository!({ rootDir: "/s" }), null);

  const io = scriptedIo(["y", "integry/propr", ""]);
  assert.deepEqual(await buildSequentialPrompts(io).addRepository!({ rootDir: "/s" }), {
    fullName: "integry/propr",
    baseBranch: undefined,
  });
});

test("addRepository preserves a legal Unicode branch while trimming only ASCII form padding", async () => {
  for (const [entered, expected] of [["  main\u00a0  ", "main\u00a0"], ["\u00a0", "\u00a0"], ["   ", undefined]]) {
    const io = scriptedIo(["y", "integry/propr", entered!]);
    assert.deepEqual(await buildSequentialPrompts(io).addRepository!({ rootDir: "/s" }), {
      fullName: "integry/propr", baseBranch: expected,
    });
  }
});


// --- reporter ---------------------------------------------------------------

test("reporter prints a heading on start and a glyph + detail on settle", () => {
  const io = scriptedIo([]);
  const reporter = buildSequentialReporter(io);
  reporter.onStepStart!({ id: "check", title: "Environment checks", description: "Verify Docker.", optional: false, status: "active" });
  reporter.onLog!("pulling propr/api…");
  reporter.onStepSettled!({ id: "check", title: "Environment checks", description: "Verify Docker.", optional: false, status: "done", detail: "8 checks ok" });

  const text = io.lines.join("\n");
  assert.match(text, /Environment checks/);
  assert.match(text, /pulling propr\/api/);
  assert.match(text, /8 checks ok/);
});

test("reporter surfaces the next action for a failed step", () => {
  const io = scriptedIo([]);
  buildSequentialReporter(io).onStepSettled!({
    id: "check",
    title: "Environment checks",
    description: "",
    optional: false,
    status: "failed",
    detail: "Docker daemon unreachable",
    nextAction: "Start Docker, then re-run setup.",
  });
  assert.match(io.lines.join("\n"), /Start Docker, then re-run setup\./);
});

// --- entry point ------------------------------------------------------------

test("runSequentialSetup fails fast with guidance when stdin is not a TTY", async () => {
  await assert.rejects(
    runSequentialSetup({ input: { isTTY: false } as NodeJS.ReadableStream & { isTTY?: boolean } }),
    (error) => {
      assert.ok(error instanceof SequentialSetupUnavailableError);
      assert.match(error.message, /interactive terminal/);
      assert.match(error.message, /propr init stack/);
      return true;
    }
  );
});

// --- full engine run --------------------------------------------------------

function okChecks(rootDir: string): ChecksOutcome {
  return {
    rootDir,
    anyFail: false,
    cfg: {} as ChecksOutcome["cfg"],
    results: [
      { name: "Docker installed", status: "ok", detail: "Docker version 27", group: "Docker" },
      { name: "Docker daemon", status: "ok", detail: "daemon is reachable", group: "Docker" },
    ],
  };
}

function mockActions(overrides: Partial<SetupActions> = {}): SetupActions {
  return {
    runChecks: async ({ root }) => okChecks(root ?? "/stack"),
    inspectStackInit: (rootDir) => ({ rootDir, envExists: true, dirs: { data: true, logs: true, repos: true }, initialized: true }),
    inspectDatastoreAdministrators: async () => ({ status: "has-admin", databasePath: "/stack/data/propr.sqlite" }),
    scaffoldStack: async ({ root }) => {
      throw new Error(`scaffoldStack must not run for an initialized stack (${root})`);
    },
    persistStackRoot: async () => undefined,
    readEnvVars: () => ({ GITHUB_USER_WHITELIST: "alice,bob" }),
    applyEnvSelection: () => ({ written: [], skipped: [] }),
    clearEnvKeys: () => undefined,
    detectGithubAuthMode: () => ({ mode: "app", warnings: [] }),
    prepareAgentCredentialDir: () => undefined,
    pullImages: async () => ({ pulledCore: ["propr/api"], pulledAgents: [], failedCore: [], failedAgents: [] }),
    isStackRunning: async () => false,
    startStack: async () => undefined,
    checkBackendHealth: async () => ({ healthy: true, detail: "API healthy" }),
    configureVisualPreviewCredential: async () => ({ status: 'already-configured' }),
    addRepository: async () => undefined,
    resolveUiUrl: async () => "http://localhost:3000",
    openUrl: async () => undefined,
    saveWhitelistSetting: async () => undefined,
    // Relay enrollment / login actions — inert by default.
    hasGithubToken: () => true,
    fetchRelayInstallations: async () => ({ username: "octocat", installations: [] }),
    enrollRelay: async () => ({ relayUrl: "https://relay/v1", token: "prt_test" }),
    loginWithGithub: async () => true,
    // Agent enablement / image-login actions — inert so the scripted run never
    // reaches the backend, Docker, or an extra login prompt.
    listAgents: async () => [],
    addAgent: async () => undefined,
    loginableAgents: async () => [],
    loginAgent: async () => ({ available: false, success: false }),
    validateAgents: async (_root, types) => types.map((type) => ({ type, status: "ok", detail: "connected" })),
    ...overrides,
  };
}

function statusOf(state: SetupState, id: Parameters<typeof getStep>[1]): string | undefined {
  return getStep(state, id)?.status;
}

test("runSequentialSetup drives the engine end to end through scripted answers", async () => {
  // Answers, in prompt order for an already-initialized stack:
  //   resolveStackRoot (blank → keep /stack), re-scaffold? (n),
  //   selectAgents (blank → detected), githubAuth (blank → keep),
  //   configureIntake (blank → recommended default), confirmStartStack (blank → yes),
  //   whitelist (blank → keep current), addRepository (n), launchUi (n).
  const io = scriptedIo(["", "n", "", "", "", "", "", "n", "n"]);

  const result = await runSequentialSetup({
    io,
    root: "/stack",
    actions: mockActions(),
  });

  assert.equal(result.completed, true);
  assert.equal(statusOf(result.state, "init-stack"), "skipped");
  assert.equal(statusOf(result.state, "start-stack"), "done");

  const text = io.lines.join("\n");
  assert.match(text, /ProPR setup/);
  assert.match(text, /Setup complete/);
});

test("no-TUI setup recovers from zero installations before opening its legacy picker", async () => {
  const io = scriptedIo(["", "n", "", "1", "", "", "", "", "2", "", "", "n", "n"]);
  const opened: string[] = [];
  const env: Record<string, string> = { GITHUB_EVENT_INTAKE_MODE: "polling" };
  let discoveries = 0;
  let enrolledId: string | undefined;

  const result = await runSequentialSetup({
    io,
    root: "/stack",
    actions: mockActions({
      readEnvVars: () => ({ ...env }),
      applyEnvSelection: (_root, vars) => {
        Object.assign(env, vars);
        return { written: Object.keys(vars), skipped: [] };
      },
      detectGithubAuthMode: () => env.GH_AUTH_MODE === "relay"
        ? { mode: "relay", warnings: [] }
        : { mode: "none", warnings: [] },
      hasGithubToken: () => true,
      fetchRelayInstallations: async () => ({
        username: "octocat",
        installations: ++discoveries === 1
          ? []
          : [{ installation_id: 42, account_login: "octo-org", account_type: "Organization" }],
      }),
      openUrl: async url => { opened.push(url); },
      enrollRelay: async ({ relayUrl, installationId }) => {
        enrolledId = installationId;
        return { relayUrl: relayUrl ?? DEFAULT_PROPR_GH_RELAY_URL, token: "prt_test" };
      },
    }),
  });

  assert.equal(result.completed, true);
  assert.equal(discoveries, 3);
  assert.equal(enrolledId, "42");
  assert.deepEqual(opened, ["https://github.com/apps/propr-dev/installations/new"]);
  assert.match(io.lines.join("\n"), /GitHub App installation complete\?[\s\S]*Choose a GitHub App installation[\s\S]*octo-org/);
});

test("no-TUI custom-App setup logs in before polling protected status", async () => {
  // Root + re-scaffold + agents; choose custom App and enter its three values;
  // accept GitHub user login; then accept/skip the remaining defaults.
  const io = scriptedIo(["", "n", "", "3", "2", "123", "/keys/app.pem", "456", "", "", "", "", "n", "n"]);
  let tokenPresent = false;
  let loginCalled = false;
  let healthCalled = false;

  const result = await runSequentialSetup({
    io,
    root: "/stack",
    actions: mockActions({
      hasGithubToken: () => tokenPresent,
      loginWithGithub: async () => {
        loginCalled = true;
        tokenPresent = true;
        return true;
      },
      checkBackendHealth: async () => {
        healthCalled = true;
        assert.equal(tokenPresent, true, "setup must authenticate before GET /api/status");
        return { healthy: true, detail: "API healthy" };
      },
    }),
  });

  assert.equal(loginCalled, true);
  assert.equal(healthCalled, true);
  assert.equal(result.completed, true);
  assert.match(io.lines.join("\n"), /Log in to GitHub now\?/);
  assert.match(io.lines.join("\n"), /protected backend API steps/);
});

test("runSequentialSetup reports an unfinished run when a required step fails", async () => {
  // The check step fails immediately, so no further prompts are consumed.
  const io = scriptedIo([]);
  const result = await runSequentialSetup({
    io,
    root: "/stack",
    actions: mockActions({
      runChecks: async ({ root }) => ({
        rootDir: root ?? "/stack",
        anyFail: true,
        cfg: {} as ChecksOutcome["cfg"],
        results: [{ name: "Docker daemon", status: "fail", detail: "daemon unreachable", group: "Docker" }],
      }),
    }),
  });

  assert.equal(result.completed, false);
  assert.equal(statusOf(result.state, "check"), "failed");
  assert.match(io.lines.join("\n"), /did not finish/);
});

test("custom App creation uses the selected root and keeps the configuration it saved", async () => {
  const io = scriptedIo(["2", "1", "https://propr.example.com", "integry"]);
  let received: unknown;
  const hooks = buildSequentialPrompts(io, undefined, async options => {
    received = options;
    return { envPath: "/stack/.env", keyPath: "/stack/key.pem", backupPath: undefined, fields: [], checks: [] };
  });
  const decision = await hooks.configureGithubAuth!({ current: { mode: "none", warnings: [] }, rootDir: "/selected-stack" });
  assert.deepEqual(received, { root: "/selected-stack", publicUrl: "https://propr.example.com", org: "integry", browser: !process.env.SSH_CONNECTION });
  assert.deepEqual(decision, { keep: true });
});

test("custom App creation confirms and forces replacement for a stray credential key", async t => {
  const root = mkdtempSync(join(tmpdir(), "propr-sequential-credentials-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".env"), "GH_WEBHOOK_SECRET=stray-secret\n");
  const io = scriptedIo(["2", "1", "y", "https://propr.example.com", ""]);
  let receivedForce: boolean | undefined;
  const hooks = buildSequentialPrompts(io, undefined, async options => {
    receivedForce = options.force;
    return { envPath: join(root, ".env"), keyPath: join(root, "key.pem"), backupPath: undefined, fields: [], checks: [] };
  });
  assert.deepEqual(await hooks.configureGithubAuth!({ current: { mode: "none", warnings: [] }, rootDir: root }), { keep: true });
  assert.equal(receivedForce, true);
  assert.match(io.lines.join("\n"), /Replace the current GitHub authentication/);
});

for (const mode of ['relay', 'app'] as const) test(`declining ${mode} replacement keeps authentication without creating an App`, async () => {
  const io = scriptedIo(['3', '1', '']);
  const hooks = buildSequentialPrompts(io, undefined, async () => { throw new Error('must not create'); });
  assert.deepEqual(await hooks.configureGithubAuth!({ current: { mode, warnings: [] } }), { keep: true });
  assert.match(io.lines.join('\n'), /timestamped .env backup/);
});

test('sequential paste prompts propagate cancellation into readline', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const io = createReadlineIo(input, output);
  const controller = new AbortController();
  try {
    const answer = io.ask('Paste redirect: ', { mask: true, signal: controller.signal });
    controller.abort();
    await assert.rejects(answer, { name: 'AbortError' });
  } finally { io.close(); input.destroy(); output.destroy(); }
});

test('own-App public URL re-prompts after Enter and invalid URL forms before creation', async () => {
  const io = scriptedIo(['2', '1', '', 'ftp://example.com', 'https://user:secret@example.com', 'https://example.com?q=1', 'https://example.com#fragment', ' https://propr.example.com ', '']);
  let calls = 0;
  const hooks = buildSequentialPrompts(io, undefined, async options => {
    calls++;
    assert.equal(options.publicUrl, 'https://propr.example.com');
    return { envPath: '/stack/.env', keyPath: '/stack/key.pem', backupPath: undefined, fields: [], checks: [] };
  });
  assert.deepEqual(await hooks.configureGithubAuth!({ current: { mode: 'none', warnings: [] }, rootDir: '/stack' }), { keep: true });
  assert.equal(calls, 1);
  assert.equal(io.lines.filter(line => line.includes('Public ProPR URL')).length, 6);
  assert.match(io.lines.join('\n'), /absolute HTTP\(S\) public URL/);
  assert.match(io.lines.join('\n'), /without credentials, query parameters, or a fragment/);
});

test('cancelling a repeated public URL prompt stops setup before creation', async () => {
  const io = scriptedIo(['2', '1', '']);
  const ask = io.ask;
  let questions = 0;
  io.ask = async (...args) => {
    if (++questions === 4) throw new DOMException('cancelled', 'AbortError');
    return ask(...args);
  };
  const hooks = buildSequentialPrompts(io, undefined, async () => { assert.fail('must not create'); });
  await assert.rejects(hooks.configureGithubAuth!({ current: { mode: 'none', warnings: [] } }), { name: 'AbortError' });
});
