import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { AgentRunAdmissionReport } from "../api/index.js";
import { ADMISSION_HEADERS, ADMISSION_RUNNER_HEADERS, createAdmissionCommand, formatAdmissionReport, formatAdmissionRows, formatAdmissionRunnerRows, formatRuntimeLines } from "./admissionCommands.js";

const originalFetch = globalThis.fetch;
const originalConsoleLog = console.log;

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.log = originalConsoleLog;
});

const states = (running: number, reserved = 0, recovering = 0) => ({ reserved, running, draining: 0, recovering, total: running + reserved + recovering });
const waiting = (globalLimit: number, agentCeiling: number) => ({ total: globalLimit + agentCeiling, globalLimit, agentCeiling, recovering: 0, starting: 0 });

function report(): AgentRunAdmissionReport {
  return {
    asOf: "2026-11-13T10:00:00.000Z",
    admission: {
      enabled: true, agentCeilingsConfigured: true,
      global: {
        limit: 3, limitSource: "PROPR_AGENT_RUN_LIMIT", generation: 0, nestedLimit: 4, nestedLimitSource: "default",
        configuration: { status: "current", admitting: true, stored: { limit: 3, generation: 0 } },
        inUse: 3, holders: states(2, 1), unattributedHolders: 0,
        nested: { total: 1, chargedUnderParent: 1, countedAgainstOtherAgent: 0 }, waiting: waiting(1, 2), deferred: 4,
      },
    },
    agents: [
      {
        alias: "cloud", ceiling: null, inUse: 2, holders: states(1, 1), nested: { total: 1, chargedUnderParent: 1, countedAgainstCeiling: 0 },
        waiting: waiting(1, 0), deferred: 0, tasks: [{ taskId: "task-cloud", alias: "cloud", state: "running", nested: false }],
      },
      {
        alias: "local-llama", ceiling: 1, inUse: 1, holders: states(1), nested: { total: 0, chargedUnderParent: 0, countedAgainstCeiling: 0 },
        waiting: waiting(0, 2), deferred: 4, tasks: [{ taskId: "task-local", alias: "local-llama", state: "waiting", waitReason: "alias_limit", nested: false }],
      },
    ],
    queueWorkers: { label: "Queue worker concurrency: …", inUse: 5, total: 5, workers: 1 },
    repositoryWorkflowSlots: { label: "Repository workflow slots: …", repositories: [{ repository: "acme/app", inUse: 2, limit: 2, waiting: 1 }] },
    subscriptionUsage: "Subscription usage (provider quota through Agent Tank) is not part of this report; read it with get_provider_usage or the automation capacity routes.",
  };
}

test("admission rows show the global limit first, then each agent with its ceiling and waits split by reason", () => {
  assert.deepEqual(formatAdmissionRows(report()), [
    ["(global)", "3", "3", "2", "1", "0", "0", "1", "1", "2", "0", "4"],
    ["cloud", "—", "2", "1", "1", "0", "0", "1", "1", "0", "0", "0"],
    ["local-llama", "1", "1", "1", "0", "0", "0", "0", "0", "2", "0", "4"],
  ]);
  assert.equal(ADMISSION_HEADERS.length, 12);
});

test("the readable report labels every limit and lists visible tasks", () => {
  const text = formatAdmissionReport(report()).join("\n");
  assert.match(text, /Global limit 3 \(PROPR_AGENT_RUN_LIMIT\) · generation 0 · nested executions per parent 4 \(default\)/);
  assert.match(text, /^Agent +Ceiling +In use +Running/m);
  assert.match(text, /^local-llama +1 +1 +1 +0 +0 +0 +0 +0 +2 +0 +4$/m);
  assert.match(text, /local-llama {2}waiting \(alias_limit\) {2}task-local/);
  assert.match(text, /Queue workers: 5 of 5 job slots in use across 1 worker\(s\)\./);
  assert.match(text, /acme\/app {2}2\/2 in use, 1 waiting/);
  assert.match(text, /Subscription usage \(provider quota through Agent Tank\) is not part of this report; see 'propr tank'\./);
  assert.doesNotMatch(text, /get_provider_usage|capacity routes/);
});

test("a changed limit at an unchanged generation is printed as refused, not as free capacity", () => {
  const base = report();
  const refused: AgentRunAdmissionReport = {
    ...base, agents: [],
    admission: { ...base.admission, global: { ...base.admission.global!, limit: 5, inUse: 0, configuration: { status: "mismatch", admitting: false, stored: { limit: 3, generation: 0 } } } },
  };
  assert.equal(formatAdmissionRows(refused)[0][1], "refused");
  const text = formatAdmissionReport(refused).join("\n");
  assert.match(text, /^Admission refuses every launch: the stored configuration \(limit 3, generation 0\) does not match this one \(limit 5, generation 0\)\.$/m);
  assert.match(text, /For a compatible protocol with a limit\/generation mismatch, configure a generation higher than 0 on every process/);
  assert.doesNotMatch(text, /^\(global\) +5 /m);

  const pending: AgentRunAdmissionReport = {
    ...base,
    admission: { ...base.admission, global: { ...base.admission.global!, limit: 5, generation: 1, configuration: { status: "pending_generation", admitting: true, stored: { limit: 3, generation: 0 } } } },
  };
  assert.equal(formatAdmissionRows(pending)[0][1], "5");
  assert.match(formatAdmissionReport(pending).join("\n"), /^Generation change pending: the stored configuration is limit 3, generation 0\. The next admission attempt fences and removes every older reservation, then switches to limit 5, generation 1\.$/m);
  assert.doesNotMatch(formatAdmissionReport(base).join("\n"), /refuses|pending|No configuration stored/, "a current configuration adds no line");
});

for (const generation of [0, 1]) {
  test(`incompatible protocol recovery guidance does not promise that generation ${generation} will admit`, () => {
    const base = report();
    const configured = { limit: 3, generation };
    // Legacy protocol records remain mismatched even after draining and raising the generation.
    const configuration = { status: "mismatch", admitting: false, stored: { limit: 3, generation: 0 } } as const;
    const refused: AgentRunAdmissionReport = {
      ...base, agents: [],
      admission: { ...base.admission, global: { ...base.admission.global!, ...configured, inUse: 0, configuration } },
    };
    assert.equal(formatAdmissionRows(refused)[0][1], "refused");
    const text = formatAdmissionReport(refused).join("\n");
    assert.match(text, /For a compatible protocol with a limit\/generation mismatch, configure a generation higher/);
    assert.match(text, /For an incompatible admission protocol, draining and raising the generation are insufficient/);
    assert.match(text, /Rolling restarts with mixed versions/);
    assert.match(text, /drain with the existing version, stop every execution process, confirm Redis holders and physical Docker work are empty, then reset only the admission configuration key/);
    assert.match(text, /Never clear holder records to force an upgrade/);
  });
}

test("with admission off the report says so and still prints the other limits", () => {
  const off: AgentRunAdmissionReport = { ...report(), admission: { enabled: false, agentCeilingsConfigured: false, global: null }, agents: [] };
  assert.deepEqual(formatAdmissionRows(off), []);
  const text = formatAdmissionReport(off).join("\n");
  assert.match(text, /Admission is off/);
  assert.doesNotMatch(text, /^Agent +Ceiling/m);
  assert.match(text, /Queue workers: 5 of 5/);
  assert.match(text, /acme\/app/);
});

test("repository usage that could not be read is printed as unavailable, an empty read as none in use", () => {
  const off = { enabled: false, agentCeilingsConfigured: false, global: null };
  const unreadable: AgentRunAdmissionReport = {
    ...report(), admission: off, agents: [],
    repositoryWorkflowSlots: { label: "Repository workflow slots: …", repositories: [], unavailable: "Repository workflow slots could not be read from Redis" },
  };
  const text = formatAdmissionReport(unreadable).join("\n");
  assert.match(text, /^Repository workflow slots: unavailable: Repository workflow slots could not be read from Redis\.$/m);
  assert.doesNotMatch(text, /none in use/);
  const empty: AgentRunAdmissionReport = { ...report(), admission: off, agents: [], repositoryWorkflowSlots: { label: "Repository workflow slots: …", repositories: [] } };
  assert.match(formatAdmissionReport(empty).join("\n"), /^Repository workflow slots: none in use under a limit\.$/m);
});

async function run(args: string[]): Promise<{ output: string[]; requested: string[] }> {
  const output: string[] = [];
  const requested: string[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    requested.push(new URL(String(input instanceof Request ? input.url : input)).pathname);
    return Promise.resolve(new Response(JSON.stringify(report()), { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  console.log = (...values: unknown[]) => { output.push(values.map(String).join(" ")); };
  await createAdmissionCommand().parseAsync(args, { from: "user" });
  return { output, requested };
}

test("propr admission reads the admission route and prints the table", async () => {
  const { output, requested } = await run([]);
  assert.deepEqual(requested, ["/api/agent-run-admission"]);
  assert.ok(output.some(line => /^\(global\) +3 +3/.test(line)));
});

test("propr admission --json prints the response unchanged", async () => {
  const { output } = await run(["--json"]);
  assert.deepEqual(JSON.parse(output.join("\n")), report());
});

test("the runtime section says when restricted runs are refused and how MCP is reached", () => {
  const refusing = {
    runtime: "remote", selectedBy: "PROPR_AGENT_RUNTIME", registered: ["docker", "remote"],
    capabilities: { bindMounts: true, restrictedNetwork: false, mcpPrivateNetwork: false, mcpReachableUrl: true, reattach: true },
    network: { instanceMode: "restricted" as const, enforced: true, restrictedRuns: "refused" as const, enforcement: null, refusingRuns: true, refusal: "Agent runtime \"remote\" cannot enforce the restricted network policy." },
    mcp: { transport: "reachable-url" as const, reason: "Runs reach ProPR MCP at a reachable URL with their per-run grant token." },
  };
  const text = formatAdmissionReport({ ...report(), runtime: refusing }).join("\n");
  assert.match(text, /^Agent runtime: remote \(PROPR_AGENT_RUNTIME\) · instance network mode restricted \(enforced\)$/m);
  assert.match(text, /^  Restricted runs: REFUSED \(the instance mode is restricted and enforced, so runs are being refused now\)\.$/m);
  const notEnforced = { ...refusing, network: { ...refusing.network, enforced: false, refusingRuns: false } };
  assert.equal(formatRuntimeLines(notEnforced)[1], "  Restricted runs: REFUSED (the instance default is restricted but not enforced: runs whose effective policy remains restricted will be refused).");
  assert.match(text, /^  ProPR MCP: reachable-url\. /m);
  const docker = { ...refusing, runtime: "docker", selectedBy: "default", network: { ...refusing.network, instanceMode: "open" as const, enforced: false, restrictedRuns: "enforced" as const, refusingRuns: false, refusal: undefined, enforcement: { method: "egress-proxy-socket", description: "" } } };
  assert.deepEqual(formatRuntimeLines(docker).slice(0, 2), ["Agent runtime: docker (default) · instance network mode open", "  Restricted runs: enforced by egress-proxy-socket."]);
  assert.deepEqual(formatRuntimeLines(null, "Unknown agent runtime \"sprites\""), ["Agent runtime: unavailable: Unknown agent runtime \"sprites\""]);
  assert.deepEqual(formatRuntimeLines(undefined), [], "an older server without the section adds nothing");
  assert.ok(!formatRuntimeLines(refusing).some((line) => line.includes("Visual previews")), "an older server without visual previews adds no line");
  const previews = { ...refusing, visualPreviews: { images: "available" as const, video: "unavailable" as const, source: "sprite-setup" as const, reason: "The Sprite is missing ffmpeg." } };
  assert.equal(formatRuntimeLines(previews).at(-1), "  Visual previews: images available, video unavailable. The Sprite is missing ffmpeg.");
});

test("the per-runner table follows the agent table with connection, effective limit and waits by reason", () => {
  const withRunners: AgentRunAdmissionReport = {
    ...report(),
    runners: [
      {
        runner: "docker", limit: null, inUse: 2, holders: states(2), nested: { total: 0, chargedUnderParent: 0, countedAgainstLimit: 0 },
        waiting: { ...waiting(1, 0), runnerLimit: 0 }, connection: "not_applicable", effectiveLimit: null, waitReasons: ["1 waiting on the global limit"],
      },
      {
        runner: "build-box", limit: 4, inUse: 2, holders: states(1, 1), nested: { total: 0, chargedUnderParent: 0, countedAgainstLimit: 0 },
        waiting: { total: 2, globalLimit: 0, agentCeiling: 0, runnerLimit: 2, recovering: 0, starting: 0 },
        connection: "connected", effectiveLimit: 2, waitReasons: ["2 waiting on the runner limit"],
      },
      // An older server: no connection, effective limit or reasons.
      { runner: "legacy", limit: 3, inUse: 0, holders: states(0), nested: { total: 0, chargedUnderParent: 0, countedAgainstLimit: 0 }, waiting: waiting(0, 0) },
    ],
  };
  assert.equal(ADMISSION_RUNNER_HEADERS.length, 9);
  assert.deepEqual(formatAdmissionRunnerRows(withRunners), [
    ["docker", "not_applicable", "—", "2", "2", "1", "0", "1", "1 waiting on the global limit"],
    ["build-box", "connected", "2", "2", "1", "2", "2", "0", "2 waiting on the runner limit"],
    ["legacy", "—", "3", "0", "0", "0", "0", "0", "—"],
  ]);
  const text = formatAdmissionReport(withRunners).join("\n");
  assert.match(text, /^Runner +Connection +Limit +In use +Running +Waiting +Wait runner +Wait global +Wait reasons$/m);
  assert.match(text, /^build-box +connected +2 +2 +1 +2 +2 +0 +2 waiting on the runner limit$/m);
  assert.ok(text.indexOf("Wait reasons") > text.indexOf("local-llama"), "the runner table comes after the agent table");
  assert.match(text, /Wait runner: launches waiting on the runner's limit/);
  assert.doesNotMatch(formatAdmissionReport(report()).join("\n"), /Wait reasons/, "no runners, no runner table");
});
