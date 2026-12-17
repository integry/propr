import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  checkoutModelMatrixSummary, parseModelPairLimit, requireCheckoutModelPairs, selectAgentModelPairs, selectCheckoutModelMatrix,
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
  test("does not spend a live nightly slot on a newer target-only agent type", () => {
    const candidates = [
      { type: "antigravity", alias: "antigravity", enabled: true, supportedModels: ["antigravity-gemini-4-hydrogen"] },
      { type: "claude", alias: "claude", enabled: true, supportedModels: ["claude-opus-5-5"] },
      { type: "codex", alias: "codex", enabled: true, supportedModels: ["gpt-6.3-astra"] },
      { type: "dot", alias: "dot", enabled: true, supportedModels: ["dot-gpt-6.3-astra"] },
      { type: "grok", alias: "grok", enabled: true, supportedModels: ["grok-model"] },
      { type: "opencode", alias: "opencode", enabled: true, supportedModels: ["opencode-model"] },
      { type: "pi", alias: "pi", enabled: true, supportedModels: [] },
    ];
    const matrix = selectCheckoutModelMatrix(candidates, 4);
    assert.deepEqual(requireCheckoutModelPairs(matrix).map((pair) => pair.agent_alias), ["antigravity", "claude", "codex", "grok"]);
    assert.deepEqual(matrix.outsideScope, [{ alias: "dot", type: "dot", modelCount: 1 }]);
    assert.match(checkoutModelMatrixSummary(matrix, 4).join("\n"), /Selected 4\/5[^\n]*\nNot exercised: "dot" \("dot", 1 configured model\(s\)\)/);
    const all = requireCheckoutModelPairs(selectCheckoutModelMatrix(candidates, 0));
    assert.deepEqual(all.map((pair) => pair.agent_alias), ["antigravity", "claude", "codex", "grok", "opencode"]);
  });

  test("uses agent type rather than alias; disabled entries stay excluded", () => {
    const matrix = selectCheckoutModelMatrix([
      { type: "dot", alias: "claude", enabled: true, supportedModels: ["dot-model"] },
      { type: "claude", alias: "dot", enabled: true, supportedModels: ["stock-model"] },
      { type: "codex", alias: "off", enabled: false, supportedModels: ["codex-model"] },
    ], 0);
    assert.deepEqual(requireCheckoutModelPairs(matrix), [{ agent_alias: "dot", model_name: "stock-model" }]);
    assert.deepEqual(matrix.outsideScope, [{ alias: "claude", type: "dot", modelCount: 1 }]);
  });

  test("fails when the only models belong to unavailable or disabled agent types", () => {
    const matrix = selectCheckoutModelMatrix([
      { type: "dot", alias: "dot", enabled: true, supportedModels: ["dot-model"] },
      { type: "codex", alias: "off", enabled: false, supportedModels: ["codex-model"] },
      { type: "pi", alias: "pi", enabled: true, supportedModels: [] },
    ], 4);
    assert.throws(() => requireCheckoutModelPairs(matrix), /No enabled model.*supported by this test checkout/);
  });
});
