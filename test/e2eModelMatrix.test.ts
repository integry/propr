import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiClient } from "../packages/cli/src/api/client.js";
import { writeModelMatrixScope, writeReport } from "./e2e/report.js";
import {
  modelMatrixSummary, parseModelMatrixScope, parseModelPairLimit, requireModelMatrixPairs, selectAgentModelPairs, selectLiveModelMatrix,
} from "./e2e/modelMatrix.js";

describe("E2E model matrix selection", () => {
  const agents = [
    { alias: "zeta", supportedModels: ["z2", "z1"] },
    { alias: "alpha", supportedModels: ["a2", "a1", "a1"], defaultModel: "a2" },
    { alias: "empty", supportedModels: [] },
  ];

  test("uses each configured default as the representative before remaining models", () => {
    assert.deepEqual(selectAgentModelPairs(agents, 3), [
      { agent_alias: "alpha", model_name: "a2" },
      { agent_alias: "zeta", model_name: "z1" },
      { agent_alias: "alpha", model_name: "a1" },
    ]);
  });

  test("falls back to the first deterministic model when the default is unavailable", () => {
    assert.deepEqual(selectAgentModelPairs([
      { alias: "alpha", supportedModels: ["a2", "a1"], defaultModel: "removed" },
    ], 1), [
      { agent_alias: "alpha", model_name: "a1" },
    ]);
  });

  test("zero selects the complete deduplicated matrix", () => {
    assert.deepEqual(selectAgentModelPairs(agents, 0), [
      { agent_alias: "alpha", model_name: "a2" },
      { agent_alias: "zeta", model_name: "z1" },
      { agent_alias: "alpha", model_name: "a1" },
      { agent_alias: "zeta", model_name: "z2" },
    ]);
  });

  test("parses explicit limits and falls back for invalid input", () => {
    assert.equal(parseModelPairLimit("12"), 12);
    assert.equal(parseModelPairLimit("0"), 0);
    assert.equal(parseModelPairLimit("invalid", 6), 6);
    assert.equal(parseModelPairLimit("-1", 6), 6);
  });
  test("does not spend a scheduled nightly slot on the external Dot worker", () => {
    const candidates = [
      { type: "antigravity", alias: "antigravity", enabled: true, supportedModels: ["antigravity-gemini-4-hydrogen"] },
      { type: "claude", alias: "claude", enabled: true, supportedModels: ["claude-opus-5-5"] },
      { type: "codex", alias: "codex", enabled: true, supportedModels: ["gpt-6.3-astra"] },
      { type: "dot", alias: "dot", enabled: true, supportedModels: ["dot-gpt-6.3-astra"] },
      { type: "grok", alias: "grok", enabled: true, supportedModels: ["grok-model"] },
      { type: "opencode", alias: "opencode", enabled: true, supportedModels: ["opencode-model"] },
      { type: "pi", alias: "pi", enabled: true, supportedModels: [] },
    ];
    const matrix = selectLiveModelMatrix(candidates, 4, "stock-checkout");
    assert.deepEqual(requireModelMatrixPairs(matrix).map((pair) => pair.agent_alias), ["antigravity", "claude", "codex", "grok"]);
    assert.deepEqual(matrix.outsideScope, [{ alias: "dot", type: "dot", modelCount: 1, reason: "external-worker" }]);
    assert.match(modelMatrixSummary(matrix, 4).join("\n"), /Selected 4\/5[^\n]*scope=stock-checkout; limit=4[^\n]*\nNot exercised by the scheduled checkout policy: "dot" \("dot", 1 configured model\(s\)\)/);
    const manual = selectLiveModelMatrix(candidates, 4);
    assert.deepEqual(requireModelMatrixPairs(manual).map(pair => pair.agent_alias), ["antigravity", "claude", "codex", "dot"]);
    assert.deepEqual(manual.outsideScope, []);
    assert.match(modelMatrixSummary(manual, 4)[0], /scope=live-catalog; limit=4/);
    const all = requireModelMatrixPairs(selectLiveModelMatrix(candidates, 0, "stock-checkout"));
    assert.deepEqual(all.map((pair) => pair.agent_alias), ["antigravity", "claude", "codex", "grok", "opencode"]);
  });

  test("a future checkout that recognizes Dot still schedules only ordinary supported types", () => {
    const candidates = [
      { type: "claude", alias: "claude", enabled: true, supportedModels: ["stock-model"] },
      { type: "dot", alias: "external", enabled: true, supportedModels: ["dot-model"] },
      { type: "future-provider", alias: "future", enabled: true, supportedModels: ["future-model"] },
    ];
    const futureCheckout = new Set(["claude", "dot"]);
    const scheduled = selectLiveModelMatrix(candidates, 0, "stock-checkout", futureCheckout);
    assert.deepEqual(requireModelMatrixPairs(scheduled).map(pair => pair.agent_alias), ["claude"]);
    assert.deepEqual(scheduled.outsideScope, [
      { alias: "external", type: "dot", modelCount: 1, reason: "external-worker" },
      { alias: "future", type: "future-provider", modelCount: 1, reason: "not-in-checkout" },
    ]);
    const [, external, unknown] = modelMatrixSummary(scheduled, 0);
    assert.match(external, /External worker: scheduled coverage needs a separately verified worker and CI setup/);
    assert.match(unknown, /Agent type is not in this checkout's supported catalog/);
    const manual = selectLiveModelMatrix(candidates, 0, "live-catalog", futureCheckout);
    assert.deepEqual(requireModelMatrixPairs(manual).map(pair => pair.agent_alias), ["claude", "external", "future"]);
    assert.deepEqual(manual.outsideScope, []);
  });

  test("uses agent type rather than alias; disabled entries stay excluded", () => {
    const matrix = selectLiveModelMatrix([
      { type: "dot", alias: "claude", enabled: true, supportedModels: ["dot-model"] },
      { type: "claude", alias: "dot", enabled: true, supportedModels: ["stock-model"] },
      { type: "codex", alias: "off", enabled: false, supportedModels: ["codex-model"] },
    ], 0, "stock-checkout");
    assert.deepEqual(requireModelMatrixPairs(matrix), [{ agent_alias: "dot", model_name: "stock-model" }]);
    assert.deepEqual(matrix.outsideScope, [{ alias: "claude", type: "dot", modelCount: 1, reason: "external-worker" }]);
  });

  test("fails when the only models belong to unavailable or disabled agent types", () => {
    const matrix = selectLiveModelMatrix([
      { type: "dot", alias: "dot", enabled: true, supportedModels: ["dot-model"] },
      { type: "codex", alias: "off", enabled: false, supportedModels: ["codex-model"] },
      { type: "pi", alias: "pi", enabled: true, supportedModels: [] },
    ], 4, "stock-checkout");
    assert.throws(() => requireModelMatrixPairs(matrix), /No enabled model.*stock-checkout/);
    assert.throws(() => requireModelMatrixPairs(selectLiveModelMatrix([], 4)), /No enabled model.*live-catalog/);
  });

  test("requires an explicit valid policy to narrow coverage", () => {
    assert.equal(parseModelMatrixScope(undefined), "live-catalog");
    assert.equal(parseModelMatrixScope(""), "live-catalog");
    assert.equal(parseModelMatrixScope("stock-checkout"), "stock-checkout");
    assert.throws(() => parseModelMatrixScope("unknown"), /PROPR_E2E_MODEL_MATRIX_SCOPE/);
  });
  test("renders scope, budget, and unsafe catalog presentation literally in both reports", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "e2e-matrix-summary-"));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const summary = join(root, "summary.md");
    const externalAlias = "dot![image](https://fixture.invalid)<new>`".concat("``", "\u001b[0m", "\u202e");
    const matrix = selectLiveModelMatrix([
      { type: "claude", alias: "claude", enabled: true, supportedModels: ["local-model"] },
      { type: "dot", alias: externalAlias, enabled: true, supportedModels: ["new-model"] },
    ], 4, "stock-checkout");
    const scope = modelMatrixSummary(matrix, 4);
    writeModelMatrixScope(scope, summary);
    const previous = process.cwd();
    let reportPath: string;
    try {
      process.chdir(root);
      reportPath = await writeReport({
        repo: "owner/repo", apiUrl: "https://fixture.invalid", client: Object.create(null) as ApiClient,
        planEntries: [], modelResults: [], modelMatrixScope: scope,
      });
    } finally { process.chdir(previous); }
    for (const artifact of [readFileSync(summary, "utf8"), readFileSync(reportPath, "utf8")]) {
      const expectedFence = "`".repeat(4);
      const lines = artifact.split("\n");
      const first = lines.indexOf(`${expectedFence}text`);
      assert.ok(first >= 0);
      assert.equal(lines[first + 3], expectedFence, "untrusted formatting stays inside the literal block");
      assert.match(lines[first + 1], /scope=stock-checkout; limit=4/);
      assert.ok(lines[first + 2].includes("Not exercised by the scheduled checkout policy"));
      assert.ok(lines[first + 2].includes("![image](https://fixture.invalid)<new>"));
      assert.doesNotMatch(artifact, /[\u001b\u202e]/);
      assert.ok(lines[first + 2].includes("\\u{202e}"));
    }
  });
});
