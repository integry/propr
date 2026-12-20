import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, mock, test } from "node:test";
import { Command } from "commander";
import type { RunnerStatus, RunnersStatusResponse } from "@propr/shared";
import { ApiClient } from "../api/client.js";
import type { ConfigManager } from "../config/index.js";
import { createRunnerCommand } from "./runnerCommands.js";
import {
  RUNNER_LIST_HEADERS, addRunnerAdminCommands, buildProviderRunnerRequest, buildRemoteRunnerRequest, runnerIdFromName, buildRunnerRate, coerceSettingValue, formatRunnerRow, formatRunnerTable,
  buildProviderSettingsRequest, parseLimitArgument, runRunnerAdd, runRunnerEnabled, runRunnerLimit, runRunnerList, runRunnerRate, runRunnerRelease, runRunnerRevoke,
  runRunnerSet, runRunnerToken, type RunnerSetOptions,
} from "./runnerAdminCommands.js";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");

function runner(overrides: Partial<RunnerStatus> = {}): RunnerStatus {
  return {
    id: "docker", kind: "docker", builtIn: true, enabled: true, name: null, os: "linux", arch: "amd64", emulated: false,
    connection: "not_applicable", lastSeenAt: null, capabilities: [],
    limits: { inferred: 4, inferredSource: "cpus", operator: null, effective: 4 },
    running: 1, waiting: 0, waitReasons: { globalLimit: 0, agentCeiling: 0, runnerLimit: 0, recovering: 0, starting: 0 },
    rate: null, rateSource: "none", hourlyUsd: null, packages: null, load: null, enrolment: null, provider: null, machines: [],
    usedBy: ["claude"], health: "ok", atLimitSince: null,
    ...overrides,
  };
}

const remote = runner({
  id: "mac-mini", kind: "remote", builtIn: false, name: "mac-mini", os: "darwin", arch: "arm64", emulated: true,
  connection: "connected", lastSeenAt: "2026-12-13T11:55:00.000Z",
  enrolment: { runnerId: "mac-mini", name: "mac-mini", state: "active", labels: [], enrolledAt: null, publicKeyFingerprint: null, enrolmentTokenExpiresAt: null },
  limits: { inferred: 3, inferredSource: "memory", operator: 2, effective: 2 }, running: 2, waiting: 1,
  rate: { monthlyUsd: 60 }, rateSource: "operator", hourlyUsd: 0.0822,
  packages: { status: "ready", activePackages: ["jq", "ripgrep"] }, health: "at_limit", atLimitSince: "2026-12-13T11:50:00.000Z",
});
const provider = runner({
  id: "hetzner", kind: "plugin", builtIn: false, os: null, arch: null, emulated: null, connection: "connected",
  limits: { inferred: null, inferredSource: null, operator: null, effective: null }, running: 0,
  rate: null, rateSource: "provider", hourlyUsd: 0.05,
  provider: {
    plugin: "hetzner", provider: "cloud", mode: "host", maxMachines: 3, minWarm: 1, runsPerMachine: 2, idleSeconds: 600, joinTimeoutSeconds: 300,
    settings: { serverType: "cpx31" },
  },
  machines: [
    {
      provisioningId: "prov-1", machineId: "srv-42", runnerId: "hetzner-srv-42", mode: "host", state: "ready",
      requestedAt: "2026-12-13T10:00:00.000Z", joinedAt: "2026-12-13T10:02:00.000Z", destroyedAt: null, ageSeconds: 7500, costUsd: 0.1, lastError: null,
    },
    {
      provisioningId: "prov-0", machineId: null, runnerId: null, mode: "host", state: "destroyed",
      requestedAt: "2026-12-13T09:00:00.000Z", joinedAt: null, destroyedAt: "2026-12-13T09:05:00.000Z", ageSeconds: 300, costUsd: null, lastError: "join timed out",
    },
  ],
});

const statusResponse: RunnersStatusResponse = { asOf: "2026-12-13T12:00:00.000Z", runners: [runner(), remote, provider], providerTypes: [], atLimitAlertSeconds: 300 };

let listed = statusResponse.runners;
interface Recorded { method: string; url: string; body: unknown }
const requests: Recorded[] = [];
let server: Server;
let client: ApiClient;

function respond(request: IncomingMessage, body: unknown): { status: number; body: unknown } {
  if (request.headers.authorization !== "Bearer admin-token") return { status: 403, body: { error: "Forbidden" } };
  const url = request.url ?? "";
  if (url.includes("/missing/")) return { status: 404, body: { error: "Unknown runner" } };
  if (request.method === "GET" && url === "/api/admin/runners/status") return { status: 200, body: { ...statusResponse, runners: listed } };
  if (request.method === "POST" && url === "/api/admin/runners/remote") {
    return {
      status: 201,
      body: {
        runner: runner({ id: "build-box", kind: "remote", connection: "pending" }),
        join: {
          token: "tok-123", expiresAt: "2026-12-13T13:00:00.000Z", instanceUrl: "https://propr.example",
          command: "propr runner join https://propr.example --token tok-123 --no-connect && propr runner install",
          sshCommand: "ssh ci@build-box 'propr runner join https://propr.example --token tok-123 --no-connect && propr runner install'",
        },
      },
    };
  }
  if (request.method === "POST" && url.endsWith("/enrolment-token")) {
    if (url.includes("/mac-mini/")) return { status: 409, body: { error: "This runner is already enrolled; revoke it and create a new runner to enrol another machine", code: "RUNNER_ALREADY_ENROLLED" } };
    const enrolment = { token: "tok-456", expiresAt: "2026-12-13T14:00:00.000Z" };
    const record = { id: "build-box", name: "Build box", kind: "remote", state: "pending", labels: [], lastSeenAt: null };
    if (url.includes("/no-url/")) return { status: 200, body: { runner: { ...record, id: "no-url" }, enrolment } };
    return {
      status: 200,
      body: {
        runner: record, enrolment,
        join: {
          ...enrolment, instanceUrl: "https://propr.example",
          command: "propr runner join https://propr.example --token tok-456 --no-connect && propr runner install",
          sshCommand: "ssh ci@build-box 'propr runner join https://propr.example --token tok-456 --no-connect && propr runner install'",
        },
      },
    };
  }
  if (request.method === "POST" && url === "/api/admin/runners/provider") return { status: 201, body: { runner: provider } };
  if (request.method === "PUT" && url.endsWith("/limit")) {
    const limit = (body as { limit: number | null }).limit;
    return { status: 200, body: { runner: runner({ id: "mac-mini", limits: { inferred: 3, inferredSource: "memory", operator: limit, effective: limit ?? 3 } }) } };
  }
  if (request.method === "PUT" && url.endsWith("/settings")) {
    const sent = body as { maxMachines: number; settings: Record<string, unknown> };
    const unchanged = sent.settings.serverType === "cpx31" && sent.maxMachines === 3;
    const machines = provider.machines.map(machine => machine.state === "destroyed" ? machine : { ...machine, outdated: true });
    return { status: 200, body: { runner: { ...provider, machines }, changed: !unchanged } };
  }
  if (request.method === "PUT" && url.endsWith("/rate")) return { status: 200, body: { runner: runner({ id: "mac-mini" }) } };
  if (request.method === "POST" && /\/(enable|disable)$/.test(url)) return { status: 200, body: { runner: runner({ id: "mac-mini", enabled: url.endsWith("/enable") }) } };
  if (request.method === "POST" && url.endsWith("/revoke")) return { status: 200, body: { runner: { id: "mac-mini", name: "Mac mini", kind: "remote", state: "revoked", labels: [], lastSeenAt: null, revokedAt: "2026-12-13T12:00:00.000Z" }, closedConnections: 1, fencedHolders: 2 } };
  if (request.method === "POST" && url.endsWith("/release-runs")) return { status: 200, body: { runner: { id: "mac-mini", name: "Mac mini", kind: "remote", state: "revoked", labels: [], lastSeenAt: null, revokedAt: "2026-12-13T12:00:00.000Z" }, releasedHolders: 2 } };
  return { status: 404, body: { error: "Not found" } };
}

before(async () => {
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", chunk => { raw += String(chunk); });
    request.on("end", () => {
      const body = raw ? JSON.parse(raw) as unknown : undefined;
      requests.push({ method: request.method ?? "", url: request.url ?? "", body });
      const result = respond(request, body);
      response.writeHead(result.status, { "content-type": "application/json" }).end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  client = clientWith("admin-token");
});
after(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => { requests.length = 0; listed = statusResponse.runners; });

function clientWith(token: string): ApiClient {
  const { port } = server.address() as AddressInfo;
  return new ApiClient({ getRemoteUrl: () => `http://127.0.0.1:${port}`, getGithubToken: () => token } as unknown as ConfigManager);
}

async function capture(run: () => Promise<number>) {
  const log = mock.method(console, "log", () => {});
  const error = mock.method(console, "error", () => {});
  try {
    const code = await run();
    return { code, out: log.mock.calls.map(call => String(call.arguments[0])), err: error.mock.calls.map(call => String(call.arguments[0])) };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

const deps = () => ({ client, now: () => NOW });

test("runner list explains held capacity after revocation without calling it a live run", () => {
  const enrolment = { ...remote.enrolment!, state: "revoked" as const, revokedAt: "2026-12-13T10:00:00.000Z" };
  const entry = { ...remote, connection: "revoked" as const, enrolment, oldestHeldSince: "2026-12-13T09:30:00.000Z" };
  const output = formatRunnerTable([entry], NOW).join("\n");
  assert.match(output, /2 held/);
  assert.match(output, /Oldest slot acquired 2h 30m ago/);
  assert.match(output, /Revoked 2h ago \(2026-12-13T10:00:00.000Z\). The machine cannot reconnect to confirm cleanup/);
  assert.match(formatRunnerTable([{ ...entry, enrolment: { ...enrolment, revokedAt: undefined } }], NOW).join("\n"), /Revoked: time unknown/);
  assert.doesNotMatch(formatRunnerTable([{ ...entry, running: 0 }, remote], NOW).join("\n"), /held|cannot reconnect/i);
});

test("the operator subcommands join run, join, status and install without clashing", () => {
  const command = addRunnerAdminCommands(createRunnerCommand());
  const names = command.commands.map(sub => sub.name());
  for (const name of ["run", "join", "status", "install", "list", "add", "token", "set", "limit", "rate", "enable", "disable", "revoke", "release"]) assert.ok(names.includes(name), name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(command.commands.find(sub => sub.name() === "revoke")!.options.some(option => option.long === "--yes"));
  // `runnerCommands.ts` stays free of the API client: the agent image bundles it alone.
  assert.ok(!createRunnerCommand().commands.some(sub => sub.name() === "list"));
});

test("runner list prints one row per runner with limits, rate source and health, and machines under provider runners", async () => {
  const { code, out, err } = await capture(() => runRunnerList({}, deps()));
  assert.equal(code, 0);
  assert.deepEqual(err, []);
  assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), ["GET /api/admin/runners/status"]);
  for (const header of RUNNER_LIST_HEADERS) assert.ok(out[0].includes(header), header);
  assert.deepEqual(formatRunnerRow(remote, NOW), [
    "mac-mini", "remote", "darwin/arm64 (emulated)", "connected", "5m ago", "3/2/2", "2", "1", "$0.08/h (operator)", "ready (2)", "[!!] at_limit",
  ]);
  assert.deepEqual(formatRunnerRow(runner(), NOW).slice(2, 11), ["linux/amd64", "not_applicable", "—", "4/—/4", "1", "0", "— (none)", "—", "ok"]);
  assert.match(out[1], /^docker +docker +linux\/amd64 +not_applicable/);
  assert.match(out[2], /^mac-mini +remote +darwin\/arm64 \(emulated\) +connected +5m ago +3\/2\/2 +2 +1 +\$0\.08\/h \(operator\) +ready \(2\) +\[!!\] at_limit$/);
  assert.match(out[3], /^hetzner +plugin +— +connected +— +—\/—\/— +0 +0 +\$0\.05\/h \(provider\)/);
  assert.equal(out[4], "    provider hetzner/cloud: 1 of 3 machine(s), 1 warm, 2 run(s) per machine");
  assert.equal(out[5], "    machine srv-42  ready  age 2h 5m  cost $0.10  runner hetzner-srv-42");
  assert.equal(out[6], "    machine prov-0  destroyed  age 5m  cost unknown  error: join timed out");
  assert.deepEqual(out, formatRunnerTable(statusResponse.runners, NOW));
});

test("runner list --json prints the API response", async () => {
  const { code, out } = await capture(() => runRunnerList({ json: true }, deps()));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out[0]), statusResponse);
});

test("runner list without administration prints the access message", async () => {
  const { code, err } = await capture(() => runRunnerList({}, { client: clientWith("member-token") }));
  assert.equal(code, 1);
  assert.match(err[0], /Access denied\. Managing runners needs an instance administrator/);
});

test("runner add prints the join command, the SSH command and the token's expiry, once", async () => {
  const { code, out } = await capture(() => runRunnerAdd("build-box", { label: ["linux", "gpu"], expiresIn: "3600", ssh: "ci@build-box" }, deps()));
  assert.equal(code, 0);
  assert.deepEqual(requests.map(r => [`${r.method} ${r.url}`, r.body]), [
    ["POST /api/admin/runners/remote", { name: "build-box", id: "build-box", labels: ["linux", "gpu"], expiresInSeconds: 3600, sshTarget: "ci@build-box" }],
  ]);
  const text = out.join("\n");
  assert.match(text, /Runner build-box added\. Its one-time join token expires at 2026-12-13T13:00:00\.000Z\./);
  assert.match(text, /^ {2}propr runner join https:\/\/propr\.example --token tok-123 --no-connect && propr runner install$/m);
  assert.match(text, /^ {2}ssh ci@build-box 'propr runner join https:\/\/propr\.example --token tok-123 --no-connect && propr runner install'$/m);
  assert.match(text, /The token is shown only once/);
  assert.match(text, /if it is lost or expires before the machine joins, run 'propr runner token build-box'/, "points at a recovery that exists");
  assert.doesNotMatch(text, /add the runner again/, "adding it again fails: its id and name are taken");
});

test("runner token replaces a pending runner's join token and prints the join commands with it", async () => {
  const { code, out, err } = await capture(() => runRunnerToken("build-box", { expiresIn: "7200", ssh: "ci@build-box" }, deps()));
  assert.equal(code, 0);
  assert.deepEqual(err, []);
  assert.deepEqual(requests.map(r => [`${r.method} ${r.url}`, r.body]), [
    ["GET /api/admin/runners/status", undefined],
    ["POST /api/admin/runners/build-box/enrolment-token", { expiresInSeconds: 7200, sshTarget: "ci@build-box" }],
  ]);
  const text = out.join("\n");
  assert.match(text, /Runner build-box: new one-time join token, expires at 2026-12-13T14:00:00\.000Z\. The previous token no longer works\./);
  assert.match(text, /^ {2}propr runner join https:\/\/propr\.example --token tok-456 --no-connect && propr runner install$/m);
  assert.match(text, /^ {2}ssh ci@build-box 'propr runner join https:\/\/propr\.example --token tok-456 --no-connect && propr runner install'$/m);
});

test("runner token without a configured instance URL prints the bare token; an enrolled runner is refused with what to do", async () => {
  let result = await capture(() => runRunnerToken("no-url", {}, deps()));
  assert.equal(result.code, 0);
  assert.deepEqual(requests.map(r => r.body), [undefined, {}]);
  assert.match(result.out.join("\n"), /^ {2}propr runner join <instance url> --token tok-456 --no-connect && propr runner install$/m);

  result = await capture(() => runRunnerToken("mac-mini", {}, deps()));
  assert.equal(result.code, 1);
  assert.match(result.err[0], /Runner mac-mini is not waiting to join .*revoke it and add a new runner/);

  result = await capture(() => runRunnerToken("missing", {}, deps()));
  assert.equal(result.code, 1);
  assert.match(result.err[0], /No runner missing/);
});

test("runner add derives the runner id from the name, as --id's help says, unless --id is given", () => {
  assert.equal(buildRemoteRunnerRequest("suse2", {}).id, "suse2");
  assert.equal(buildRemoteRunnerRequest("My Mac Mini", {}).id, "my-mac-mini");
  assert.equal(buildRemoteRunnerRequest("2nd box!", {}).id, "nd-box");
  assert.equal(buildRemoteRunnerRequest("a".repeat(40), {}).id, "a".repeat(32));
  assert.equal(buildRemoteRunnerRequest("suse2", { id: "other" }).id, "other");
  // Nothing usable, or a built-in id: the instance picks one.
  assert.equal(buildRemoteRunnerRequest("123", {}).id, undefined);
  assert.equal(buildRemoteRunnerRequest("docker", {}).id, undefined);
  assert.equal(runnerIdFromName("Build Box"), "build-box");
});

test("runner add rejects provider-only flags without --provider and needs a name", async () => {
  let result = await capture(() => runRunnerAdd("box", { maxMachines: "2" }, deps()));
  assert.equal(result.code, 1);
  assert.match(result.err[0], /--max-machines only apply with --provider/);
  result = await capture(() => runRunnerAdd(undefined, {}, deps()));
  assert.equal(result.code, 1);
  assert.match(result.err[0], /needs a name/);
  assert.equal(requests.length, 0);
});

test("runner add --provider sends the provider body with coerced settings", async () => {
  const { code, out } = await capture(() => runRunnerAdd(undefined, {
    provider: "hetzner/cloud", id: "hetzner", maxMachines: "3", minWarm: "0", runsPerMachine: "2", idleSeconds: "600", joinTimeoutSeconds: "300", limit: "4",
    setting: ["serverType=cpx31", "ipv6=false", "volumeGb=40", "ratio=0.5", "label=a=b", "zip=01234x"],
  }, deps()));
  assert.equal(code, 0);
  assert.deepEqual(requests.map(r => [`${r.method} ${r.url}`, r.body]), [["POST /api/admin/runners/provider", {
    id: "hetzner", plugin: "hetzner", provider: "cloud", maxMachines: 3, minWarm: 0, runsPerMachine: 2, idleSeconds: 600, joinTimeoutSeconds: 300, limit: 4,
    settings: { serverType: "cpx31", ipv6: false, volumeGb: 40, ratio: 0.5, label: "a=b", zip: "01234x" },
  }]]);
  assert.match(out[0], /Runner hetzner added: provider hetzner\/cloud, up to 3 machine\(s\)\./);
  assert.equal(coerceSettingValue("true"), true);
  assert.equal(coerceSettingValue("-2"), -2);
  assert.equal(coerceSettingValue(""), "");
  assert.throws(() => buildProviderRunnerRequest(undefined, { provider: "hetzner", id: "h", maxMachines: "1" }), /<plugin>\/<provider>/);
  assert.throws(() => buildProviderRunnerRequest(undefined, { provider: "a/b", maxMachines: "1" }), /needs --id/);
  assert.throws(() => buildProviderRunnerRequest(undefined, { provider: "a/b", id: "x" }), /needs --max-machines/);
  assert.throws(() => buildProviderRunnerRequest(undefined, { provider: "a/b", id: "x", maxMachines: "0" }), /--max-machines must be an integer of at least 1/);
  assert.throws(() => buildProviderRunnerRequest(undefined, { provider: "a/b", id: "x", maxMachines: "1", ssh: "u@h" }), /--ssh only apply to a remote runner/);
  assert.throws(() => buildProviderRunnerRequest(undefined, { provider: "a/b", id: "x", maxMachines: "1", setting: ["novalue"] }), /--setting must be key=value/);
});

test("runner set sends the runner's current settings with the flags applied, and says what happens to the old machines", async () => {
  const { code, out, err } = await capture(() => runRunnerSet("hetzner", {
    setting: ["serverType=cx32", "location=hel1"], maxMachines: "4", idleSeconds: "900",
  }, deps()));
  assert.deepEqual(err, []);
  assert.equal(code, 0);
  assert.deepEqual(requests.map(r => [`${r.method} ${r.url}`, r.body]), [
    ["GET /api/admin/runners/status", undefined],
    ["PUT /api/admin/runners/hetzner/settings", {
      settings: { serverType: "cx32", location: "hel1" }, maxMachines: 4, minWarm: 1, runsPerMachine: 2, idleSeconds: 900, joinTimeoutSeconds: 300,
    }],
  ]);
  assert.match(out[0], /^Runner hetzner settings saved: up to 4 machine\(s\), 1 warm, 2 run\(s\) per machine, idle 15m, join timeout 5m; serverType=cx32, location=hel1\.$/);
  assert.match(out[1], /^1 machine\(s\) started with the previous settings take no new runs; each is retired once its runs end\./);
});

test("runner set --unset clears a provider setting; the same settings change nothing", async () => {
  listed = [runner(), remote, { ...provider, provider: { ...provider.provider!, settings: { serverType: "cpx31", location: "fsn1" } } }];
  let result = await capture(() => runRunnerSet("hetzner", { unset: ["location"] }, deps()));
  assert.equal(result.code, 0);
  assert.deepEqual((requests.at(-1)?.body as { settings: unknown }).settings, { serverType: "cpx31" });
  assert.equal(result.out[0], "Runner hetzner: the settings are already these; nothing changed.");
  result = await capture(() => runRunnerSet("hetzner", { unset: ["colour"] }, deps()));
  assert.equal(result.code, 1);
  assert.match(result.err[0], /--unset colour: runner hetzner has no provider setting 'colour'/);
});

test("runner set refuses built-in, remote and unknown runners and an empty change before sending anything", async () => {
  const cases: Array<[string, RunnerSetOptions, RegExp]> = [
    ["docker", { maxMachines: "2" }, /Runner docker is built in and configured from the environment/],
    ["mac-mini", { maxMachines: "2" }, /Runner mac-mini is a remote runner: only a provider-backed runner has settings to edit\. Use 'propr runner limit' or 'propr runner rate'/],
    ["hetzner", {}, /give at least one setting to change/],
    ["hetzner", { maxMachines: "0" }, /--max-machines must be an integer of at least 1/],
    ["hetzner", { setting: ["novalue"] }, /--setting must be key=value/],
    ["nope", { maxMachines: "2" }, /No runner nope\. Run 'propr runner list'/],
  ];
  for (const [id, options, message] of cases) {
    const result = await capture(() => runRunnerSet(id, options, deps()));
    assert.equal(result.code, 1, id);
    assert.match(result.err[0], message, id);
  }
  assert.ok(requests.every(r => r.method === "GET"), "nothing is changed");
  assert.throws(() => buildProviderSettingsRequest(remote, { minWarm: "1" }), /remote runner/);
});

test("runner limit sends a number, or null for none, and rejects anything else", async () => {
  let result = await capture(() => runRunnerLimit("mac-mini", "2", {}, deps()));
  assert.equal(result.code, 0);
  assert.equal(result.out[0], "Runner mac-mini: operator limit set to 2; effective limit 2.");
  result = await capture(() => runRunnerLimit("mac-mini", "none", {}, deps()));
  assert.equal(result.code, 0);
  assert.equal(result.out[0], "Runner mac-mini: operator limit cleared; effective limit 3.");
  assert.deepEqual(requests.map(r => [`${r.method} ${r.url}`, r.body]), [
    ["PUT /api/admin/runners/mac-mini/limit", { limit: 2 }],
    ["PUT /api/admin/runners/mac-mini/limit", { limit: null }],
  ]);
  for (const bad of ["0", "-1", "1.5", "two", ""]) {
    result = await capture(() => runRunnerLimit("mac-mini", bad, {}, deps()));
    assert.equal(result.code, 1, bad);
    assert.match(result.err[0], /^Error: the limit must be an integer of at least 1/);
  }
  assert.equal(requests.length, 2, "invalid limits send nothing");
  assert.equal(parseLimitArgument("NONE"), null);
});

test("runner limit names an unknown runner", async () => {
  const { code, err } = await capture(() => runRunnerLimit("missing", "2", {}, deps()));
  assert.equal(code, 1);
  assert.deepEqual(err, ["Error: No runner missing. Run 'propr runner list' to see the runners of this ProPR."]);
});

test("runner rate builds the rate from its flags, and --clear sends null", async () => {
  let result = await capture(() => runRunnerRate("mac-mini", { perHour: "0.5", perCpuSecond: "0.00001", perGibHour: "0.002", monthly: "60", billedWhileIdle: false }, deps()));
  assert.equal(result.code, 0);
  assert.match(result.out[0], /^Runner mac-mini: rate set to \$0\.50\/h \+ \$0\.00001\/cpu-s \+ \$0\.002\/GiB-h \+ \$60\.00\/mo \+ not billed idle\.$/);
  result = await capture(() => runRunnerRate("mac-mini", { clear: true }, deps()));
  assert.equal(result.code, 0);
  assert.match(result.out[0], /operator rate cleared/);
  assert.deepEqual(requests.map(r => [`${r.method} ${r.url}`, r.body]), [
    ["PUT /api/admin/runners/mac-mini/rate", { rate: { perHourUsd: 0.5, perCpuSecondUsd: 0.00001, perGiBHourUsd: 0.002, monthlyUsd: 60, billedWhileIdle: false } }],
    ["PUT /api/admin/runners/mac-mini/rate", { rate: null }],
  ]);
  assert.throws(() => buildRunnerRate({}), /at least one of/);
  assert.throws(() => buildRunnerRate({ billedWhileIdle: true }), /at least one of/);
  assert.throws(() => buildRunnerRate({ clear: true, perHour: "1" }), /--clear cannot be combined/);
  assert.throws(() => buildRunnerRate({ perHour: "-1" }), /--per-hour must be a non-negative number/);
  assert.deepEqual(buildRunnerRate({ monthly: "20", billedWhileIdle: true }), { monthlyUsd: 20, billedWhileIdle: true });
});

test("the rate command parses --billed-while-idle and --no-billed-while-idle", async () => {
  const seen: unknown[] = [];
  const command = addRunnerAdminCommands(new Command("runner"), { client });
  const rate = command.commands.find(sub => sub.name() === "rate")!;
  rate.action((_id: string, options: unknown) => { seen.push(options); });
  await command.parseAsync(["rate", "x", "--per-hour", "1", "--no-billed-while-idle"], { from: "user" });
  await command.parseAsync(["rate", "x", "--monthly", "1", "--billed-while-idle"], { from: "user" });
  assert.equal((seen[0] as { billedWhileIdle?: boolean }).billedWhileIdle, false);
  assert.equal((seen[1] as { billedWhileIdle?: boolean }).billedWhileIdle, true);
});

test("runner enable and disable post to their routes", async () => {
  let result = await capture(() => runRunnerEnabled("mac-mini", true, {}, deps()));
  assert.equal(result.code, 0);
  assert.equal(result.out[0], "Runner mac-mini enabled.");
  result = await capture(() => runRunnerEnabled("mac-mini", false, { json: true }, deps()));
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.out[0]).runner.enabled, false);
  assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), ["POST /api/admin/runners/mac-mini/enable", "POST /api/admin/runners/mac-mini/disable"]);
});

test("runner revoke asks first unless --yes, and reports what it closed", async () => {
  let asked = 0;
  let result = await capture(() => runRunnerRevoke("mac-mini", {}, { ...deps(), confirm: () => { asked++; return Promise.resolve(false); } }));
  assert.equal(result.code, 0);
  assert.equal(asked, 1);
  assert.match(result.out.at(-1)!, /Revoke cancelled\./);
  assert.deepEqual(requests.map(r => [r.method, r.url]), [["GET", "/api/admin/runners/status"]], "cancelling never mutates the machine");
  requests.length = 0;
  result = await capture(() => runRunnerRevoke("mac-mini", { yes: true }, { ...deps(), confirm: () => { asked++; return Promise.resolve(true); } }));
  assert.equal(result.code, 0);
  assert.equal(asked, 1, "--yes does not ask");
  assert.equal(result.out[0], "Runner mac-mini revoked: closed 1 connection(s), fenced 2 admission holder(s).");
  assert.match(result.out[1], /keep counting against the run limits .* run 'propr runner release mac-mini'/, "points at the way to free the fenced slots");
  assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), ["GET /api/admin/runners/status", "POST /api/admin/runners/mac-mini/revoke"]);
});

test("runner release asks first unless --yes, then frees a revoked runner's run slots", async () => {
  let asked = 0;
  let result = await capture(() => runRunnerRelease("mac-mini", {}, { ...deps(), confirm: () => { asked++; return Promise.resolve(false); } }));
  assert.equal(result.code, 0);
  assert.equal(asked, 1);
  assert.match(result.out.join("\n"), /none of its runs is left on the machine/);
  assert.match(result.out.at(-1)!, /Release cancelled\./);
  assert.deepEqual(requests.map(r => [r.method, r.url]), [["GET", "/api/admin/runners/status"]], "cancelling never releases");
  requests.length = 0;
  result = await capture(() => runRunnerRelease("mac-mini", { yes: true }, deps()));
  assert.equal(result.code, 0);
  assert.equal(result.out[0], "Runner mac-mini: released 2 run slot(s).");
  assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), ["GET /api/admin/runners/status", "POST /api/admin/runners/mac-mini/release-runs"]);
});

test("token and revoke follow the listed definition exactly once, even across colliding ids", async () => {
  const alias = (id: string, machine: string) => runner({ ...remote, id, enrolment: { ...remote.enrolment!, runnerId: machine } });
  listed = [alias("build-box", "gpu"), alias("gpu", "build-box"), alias("gpu-alt", "build-box")];
  assert.ok(formatRunnerTable(listed).includes("    enrolled machine: build-box"));
  assert.equal((await capture(() => runRunnerToken("gpu", { expiresIn: "300" }, deps()))).code, 0);
  const result = await capture(() => runRunnerRevoke("gpu", {}, { ...deps(), confirm: async () => {
    listed = [alias("gpu", "replacement")];
    return true;
  } }));
  assert.equal(result.code, 0);
  assert.match(result.out[0], /About to revoke runner gpu \(machine build-box\)/);
  assert.equal((await capture(() => runRunnerRevoke("raw-machine", { yes: true }, deps()))).code, 0);
  assert.deepEqual(requests.filter(r => r.method === "POST").map(r => [r.url, r.body]), [
    ["/api/admin/runners/build-box/enrolment-token", { expiresInSeconds: 300 }],
    ["/api/admin/runners/build-box/revoke", {}],
    ["/api/admin/runners/raw-machine/revoke", {}],
  ]);
});

test("no mutation for a shadowed, invalid, ambiguous or unreadable enrolment", async () => {
  const row = runner({ ...remote, id: "gpu" });
  for (const rows of [
    [runner({ ...row, enrolment: null }), runner({ ...remote, enrolment: { ...remote.enrolment!, runnerId: "gpu" } })],
    [runner({ ...row, enrolment: { ...remote.enrolment!, runnerId: "" } })],
    [runner({ ...row, kind: "docker" })],
    [row, runner({ ...row, enrolment: { ...remote.enrolment!, runnerId: "other" } })],
  ]) {
    listed = rows;
    for (const result of [await capture(() => runRunnerToken("gpu", {}, deps())), await capture(() => runRunnerRevoke("gpu", { yes: true }, deps()))]) {
      assert.equal(result.code, 1);
      assert.match(result.err[0], /no unambiguous enrolled machine/);
    }
  }
  const member = { client: clientWith("member-token") };
  assert.equal((await capture(() => runRunnerRevoke("gpu", { yes: true }, member))).code, 1);
  assert.equal((await capture(() => runRunnerToken("gpu", {}, member))).code, 1);
  assert.ok(requests.every(r => r.method === "GET"));
});
