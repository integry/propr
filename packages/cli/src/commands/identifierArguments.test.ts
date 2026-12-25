import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Command, CommanderError } from "commander";
import { createAgentCommand } from "./agentCommands.js";
import { createAgentPoolCommand } from "./agentPoolCommands.js";
import { createAutomationCommand } from "./automationCommands.js";
import { createDeployCommand } from "./deployFly.js";
import { createEventsCommand } from "./eventCommands.js";
import { createTunnelCommand } from "./tunnelCommand.js";
import { createGoalCommand } from "./goalCommands.js";
import { createHandoffsCommand } from "./handoffCommands.js";
import { createPrCommand } from "./prCommands.js";
import { createIssueCommand } from "./implementCommands.js";
import { createLogCommand } from "./logCommands.js";
import { createPlanCommand } from "./planCommands.js";
import { createPluginCommand } from "./pluginCommands.js";
import { createRelayCommand } from "./relayCommands.js";
import { addRunnerAdminCommands } from "./runnerAdminCommands.js";
import { createRunnerCommand } from "./runnerCommands.js";
import { createTaskCommand } from "./taskCommands.js";
import { createTodoCommand } from "./todoCommands.js";

interface RequestRecord { url: URL; method: string }
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** Real Commander declarations and actions; all fetches are intercepted, even
 * if validation regresses. The CLI only sees a disposable empty home. */
async function invoke(factory: () => Command, args: string[], respond: (request: RequestRecord) => Response = () => json({})) {
  const requests: RequestRecord[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const home = mkdtempSync(join(tmpdir(), "propr-blank-id-"));
  const old = { home: process.env.HOME, fetch: globalThis.fetch, log: console.log, error: console.error, exit: process.exit, code: process.exitCode };
  class ActionExit extends Error { constructor(readonly code: number) { super(`exit ${code}`); } }
  let exitCode = 0;
  try {
    process.env.HOME = home;
    process.exitCode = undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = { url: new URL(String(input)), method: init?.method ?? "GET" };
      requests.push(request);
      return respond(request);
    }) as typeof fetch;
    console.log = (...values: unknown[]) => { stdout.push(values.map(String).join(" ")); };
    console.error = (...values: unknown[]) => { stderr.push(values.map(String).join(" ")); };
    process.exit = ((code?: number) => { throw new ActionExit(Number(code ?? 0)); }) as typeof process.exit;
    const command = factory();
    const configure = (node: Command) => {
      node.exitOverride().configureOutput({ writeOut: text => stdout.push(text), writeErr: text => stderr.push(text) });
      node.commands.forEach(configure);
    };
    // Configure the full tree because separately constructed nested commands
    // (e.g. todo category) do not inherit a later exitOverride automatically.
    configure(command);
    try { await command.parseAsync(args, { from: "user" }); }
    catch (error) {
      if (error instanceof CommanderError) exitCode = error.exitCode;
      else if (error instanceof ActionExit) exitCode = error.code;
      else throw error;
    }
    exitCode ||= Number(process.exitCode ?? 0);
  } finally {
    if (old.home === undefined) delete process.env.HOME; else process.env.HOME = old.home;
    globalThis.fetch = old.fetch;
    console.log = old.log;
    console.error = old.error;
    process.exit = old.exit;
    process.exitCode = old.code;
    rmSync(home, { recursive: true, force: true });
  }
  return { exitCode, requests, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

const runnerAdmin = () => addRunnerAdminCommands(new Command("runner"));
const runner = () => createRunnerCommand({
  createBackend: () => { throw new Error("Unexpected runner start for blank identifier"); },
  createChannel: () => { throw new Error("Unexpected runner network channel for blank identifier"); },
});

test("reported plan and automation examples refuse a blank ID before fetching a list or deleting", async () => {
  const cases: Array<readonly [() => Command, (blank: string) => string[]]> = [
    [createPlanCommand, id => ["get", id]],
    [createPlanCommand, id => ["get", id, "--json"]],
    [createPlanCommand, id => ["delete", "--force", id]],
    [createAutomationCommand, id => ["show", id]],
  ];
  for (const [factory, args] of cases) for (const blank of ["", " \t "]) {
    const result = await invoke(factory, args(blank), () => json({ drafts: [] }));
    assert.notEqual(result.exitCode, 0, `${factory.name} ${JSON.stringify(args(blank))}`);
    assert.match(result.stderr, /must not be empty or whitespace-only/);
    assert.equal(result.requests.length, 0);
  }
});

test("all explicitly declared positional IDs and ID options reject empty/blank without an HTTP request", async () => {
  const cases: Array<readonly [() => Command, (blank: string) => string[]]> = [
    ...["show", "abort", "generate", "finalize", "issues"].map(name => [createPlanCommand, (id: string) => [name, id]] as const),
    ...["inspect", "get", "stop", "delete"].map(name => [createTaskCommand, (id: string) => [name, id]] as const),
    [createTaskCommand, id => ["followup", id, "a request"]],
    [createTaskCommand, id => ["revert", "acme/app", "42", "sha", id, "--dry-run"]],
    [createIssueCommand, id => ["implement", id]],
    [createIssueCommand, id => ["implement", "draft/42", "--agent", id]],
    ...["inspect", "inputs", "wait", "pause", "resume", "cancel", "continue"].map(name => [createGoalCommand, (id: string) => [name, id, "--json"]] as const),
    [createGoalCommand, id => ["input", id, "a message", "--json"]],
    [createGoalCommand, id => ["model", id, "model-name", "--json"]],
    [createGoalCommand, id => ["create", "an objective", "--agent", id, "--json"]],
    ...["run", "runs", "report", "approve", "reject", "cancel"].map(name => [createAutomationCommand, (id: string) => [name, id]] as const),
    [createPluginCommand, id => ["show", id]],
    ...["token", "set", "rate", "enable", "disable", "revoke", "release"].map(name => [runnerAdmin, (id: string) => [name, id]] as const),
    [runnerAdmin, id => ["limit", id, "3"]],
    [runnerAdmin, id => ["add", "--id", id]],
    [runner, id => ["run", "--runner-id", id]],
    [createRelayCommand, id => ["revoke", id]],
    ...["enroll", "list"].map(name => [createRelayCommand, (id: string) => [name, "--installation", id]] as const),
    [createRelayCommand, id => ["revoke", "token-1", "--installation", id]],
    ...["add", "enable", "disable", "delete"].map(name => [createAgentCommand, (id: string) => [name, id]] as const),
    [createAgentCommand, id => ["set", id, "--runtime", "runner-1"]],
    [createAgentCommand, id => ["set", "agent-1", "--runtime", id]],
    [createAgentCommand, id => ["add", "alias", "--runtime", id]],
    [createAgentPoolCommand, id => ["delete", id]],
    [createEventsCommand, id => ["list", "--project", "acme/app", "--plan", id]],
    [createEventsCommand, id => ["wait", "--project", "acme/app", "--plan", id]],
    [createLogCommand, id => ["list", "--draft", id]],
    [createLogCommand, id => ["list", "--agent", id]],
    ...["get", "complete", "delete"].map(name => [createTodoCommand, (id: string) => [name, id]] as const),
    [createTodoCommand, id => ["move", id, "1"]],
    [createTodoCommand, id => ["add", "content", "--category", id]],
    [createTodoCommand, id => ["move", "todo-1", "1", "--category", id]],
    [createTodoCommand, id => ["category", "rename", id, "name"]],
    [createTodoCommand, id => ["category", "delete", id]],
    [createTodoCommand, id => ["category", "move", id, "1"]],
  ];
  for (const [factory, args] of cases) for (const blank of ["", " \t "]) {
    const result = await invoke(factory, args(blank));
    const context = `${factory.name} ${JSON.stringify(args(blank))}`;
    assert.notEqual(result.exitCode, 0, context);
    assert.match(result.stderr + result.stdout, /must not be empty or whitespace-only/, context);
    assert.equal(result.requests.length, 0, context);
  }
});

test("already validated numeric/commit IDs still fail clearly without a request", async () => {
  const cases: Array<readonly [() => Command, (blank: string) => string[], RegExp]> = [
    [createPrCommand, id => ["readiness", id], /positive integer/],
    ...["inspect", "resume", "release"].map(name => [createHandoffsCommand, (id: string) => [name, "acme/app", id], /positive integer|PR number|pull request number/i] as const),
    [createTaskCommand, id => ["revert", "acme/app", id, "sha", "--dry-run"], /positive integer/],
    [createTaskCommand, id => ["revert", "acme/app", "42", id, "--dry-run"], /Commit hash is required/],
  ];
  for (const [factory, args, expected] of cases) for (const blank of ["", " \t "]) {
    const result = await invoke(factory, args(blank));
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr + result.stdout, expected);
    assert.equal(result.requests.length, 0);
  }
  const composite = await invoke(createIssueCommand, ["implement", " /42"]);
  assert.notEqual(composite.exitCode, 0);
  assert.match(composite.stderr, /Draft ID must not be empty or whitespace-only/);
  assert.equal(composite.requests.length, 0);
});

test("a valid opaque ID stays intact, and omitted task inspection/list IDs still list", async () => {
  const planId = "opaque-ID%/two";
  const plan = await invoke(createPlanCommand, ["get", planId, "--json"], () => json({ draft_id: planId, status: "ready" }));
  assert.equal(plan.exitCode, 0);
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.requests[0].url.pathname, `/api/planner/drafts/${encodeURIComponent(planId)}`);
  assert.equal(JSON.parse(plan.stdout).draft_id, planId);
  const list = await invoke(createPlanCommand, ["list", "--project", "acme/app", "--json"], () => json({ drafts: [], total: 0 }));
  assert.equal(list.exitCode, 0);
  assert.equal(list.requests[0].url.pathname, "/api/planner/drafts");
  const inspect = await invoke(createTaskCommand, ["inspect", "--state", "queued", "--json"], () => json({ tasks: [], total: 0, offset: 0, limit: 50 }));
  assert.equal(inspect.exitCode, 0);
  assert.equal(inspect.requests[0].url.pathname, "/api/tasks");
  assert.equal(JSON.parse(inspect.stdout).kind, "task-list");
});

test("explicit deploy, tunnel and runner identity options reject blanks during option parsing only", () => {
  // Deliberately never invoke these commands' actions, including for the valid
  // and omitted cases: no deploy, tunnel, local runner or service is started.
  const fly = () => createDeployCommand().commands.find(command => command.name() === "fly")!;
  const cases: Array<readonly [() => Command, string, string, string[]]> = [
    [fly, "machine", "machine", ["--app", "fixture-app"]],
    [fly, "installation", "installation", ["--app", "fixture-app"]],
    [fly, "instance-id", "instanceId", ["--app", "fixture-app"]],
    [createTunnelCommand, "instance-id", "instanceId", ["setup"]],
    [() => createRunnerCommand().commands.find(command => command.name() === "run")!, "instance", "instance", []],
  ];
  for (const [factory, flag, key, initial] of cases) {
    for (const blank of ["", " \t "]) {
      const output: string[] = [];
      const command = factory().exitOverride().configureOutput({ writeErr: text => output.push(text) });
      assert.throws(() => command.parseOptions([...initial, `--${flag}`, blank]), (error: unknown) => error instanceof CommanderError && error.exitCode === 1);
      assert.match(output.join(""), /must not be empty or whitespace-only/);
    }
    const omitted = factory();
    omitted.parseOptions(initial);
    assert.equal(omitted.getOptionValue(key), undefined);
    const valid = factory();
    valid.parseOptions([...initial, `--${flag}`, "opaque-ID"]);
    assert.equal(valid.getOptionValue(key), "opaque-ID");
  }
});

test("agent add from JSON refuses a blank alias before retrieving the agent list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "propr-blank-agent-file-"));
  const file = join(dir, "agent.json");
  try {
    for (const alias of ["", " \t "]) {
      writeFileSync(file, JSON.stringify({ alias, type: "codex", models: ["fixture-model"] }));
      const result = await invoke(createAgentCommand, ["add", "--file", file, "--json"]);
      assert.notEqual(result.exitCode, 0);
      assert.match(result.stderr, /Agent alias must not be empty or whitespace-only/);
      assert.equal(result.requests.length, 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
