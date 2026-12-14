import { test } from "node:test";
import * as assert from "node:assert/strict";
import { migrateSettings } from "../src/core/types";
import type { ProviderEffortConfig } from "../src/core/provider";
import {
  applyBaseModelChoice,
  applyEffortChoice,
  formatContextBadge,
  groupAntigravityCatalog,
  resolveActiveModelState,
} from "../src/core/modelCatalog";
import { OpencodeRunner } from "../src/providers/opencode/runner";
import { createMockHost } from "./helpers";

test("modelCatalog groups Antigravity models, clamps efforts, and handles OpenCode/Pi/Hermes", () => {
  const catalog = groupAntigravityCatalog([
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", contextLimit: 1_048_576 },
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", contextLimit: 1_048_576 },
    { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", contextLimit: 1_048_576 },
    { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)", contextLimit: 1_000_000 },
    { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)", contextLimit: 1_000_000 },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", contextLimit: 1_048_576 },
  ]);

  assert.equal(catalog.length, 3);
  const neon = catalog.find((e) => e.id === "gemini-4-neon")!;
  const opus = catalog.find((e) => e.id === "claude-opus-5-5")!;
  const orch = catalog.find((e) => e.id === "gemini-pro-orchestrator-neon")!;
  assert.equal(neon.label, "Gemini 4 Neon");
  assert.deepEqual(neon.efforts, ["low", "high", "xhigh"]);
  assert.equal(neon.group, "Models");
  assert.equal(orch.group, "Orchestrators");
  assert.deepEqual(orch.efforts, []);
  assert.equal(formatContextBadge(1_048_576), "1M");
  assert.equal(formatContextBadge(200_000), "200K");

  // Switching from neon-xhigh to opus (no xhigh) clamps effort cleanly to high
  const agyCfg = { binary: "agy", model: "gemini-4-neon-xhigh", options: { effort: "xhigh" } };
  const appliedOpus = applyBaseModelChoice("antigravity", agyCfg, opus);
  assert.equal(appliedOpus.rawModelId, "claude-opus-5-5-high");
  assert.equal(appliedOpus.effort, "high");
  assert.equal(agyCfg.model, "claude-opus-5-5-high");
  assert.equal(agyCfg.options.effort, "high");

  // Changing effort independently updates both cfg.model and cfg.options.effort
  applyEffortChoice("antigravity", agyCfg, "gemini-4-neon-high", "medium", catalog);
  assert.equal(agyCfg.model, "claude-opus-5-5-medium");
  assert.equal(agyCfg.options.effort, "medium");

  // Switching to orchestrator omits effort and hides effort selector
  const appliedOrch = applyBaseModelChoice("antigravity", agyCfg, orch);
  assert.equal(appliedOrch.rawModelId, "gemini-pro-orchestrator-neon");
  assert.equal(appliedOrch.effort, "");
  const orchState = resolveActiveModelState("antigravity", agyCfg, "gemini-4-neon-high", catalog);
  assert.equal(orchState.supportsEffort, false);
  assert.equal(orchState.displayLabel, "Orchestrator (Neon)");

  // OpenCode #variant effort handling
  const ocCatalog = [
    { id: "opencode-go/model-a", label: "Model A", group: "opencode-go", efforts: ["low", "high", "max"] },
    { id: "opencode-go/model-b", label: "Model B", group: "opencode-go", efforts: [] },
  ];
  const ocCfg = { binary: "opencode", model: "opencode-go/model-a", options: { agent: "" } };
  applyEffortChoice("opencode", ocCfg, "", "high", ocCatalog);
  assert.equal(ocCfg.model, "opencode-go/model-a#high");
  applyBaseModelChoice("opencode", ocCfg, ocCatalog[1]);
  assert.equal(ocCfg.model, "opencode-go/model-b", "unsupported variant must be stripped on switch");
  const ocStateB = resolveActiveModelState("opencode", ocCfg, "", ocCatalog);
  assert.equal(ocStateB.supportsEffort, false);
});

test("OpencodeRunner uses /api/model fast-path with variants, deduplicates in-flight calls, and migrateSettings validates modelCache", async () => {
  const host = createMockHost();
  const oc = new OpencodeRunner(host);
  let apiCalls = 0;
  (oc as unknown as { execCli: (b: string, args: string[]) => Promise<string> }).execCli =
    async (_b, args) => {
      apiCalls++;
      await new Promise((r) => setTimeout(r, 20));
      if (args[0] === "api" && args[2] === "/api/model") {
        return JSON.stringify({
          data: [
            {
              modelID: "deepseek-v4",
              providerID: "opencode-go",
              name: "DeepSeek V4",
              enabled: true,
              limit: { context: 1_000_000 },
              variants: [{ id: "max" }, { id: "low" }, { id: "high" }],
            },
            {
              modelID: "disabled-model",
              providerID: "opencode-go",
              enabled: false,
            },
          ],
        });
      }
      throw new Error("should not fall back when /api/model succeeds");
    };

  // Concurrent calls must share a single in-flight CLI invocation
  const [cat1, cat2] = await Promise.all([
    oc.listModelCatalog(false),
    oc.listModelCatalog(false),
  ]);
  assert.equal(apiCalls, 1, "concurrent listModelCatalog calls should deduplicate");
  assert.equal(cat1.length, 1);
  assert.equal(cat2.length, 1);
  assert.equal(cat1[0].id, "opencode-go/deepseek-v4");
  assert.equal(cat1[0].label, "DeepSeek V4");
  assert.deepEqual(cat1[0].efforts, ["low", "high", "max"]);
  assert.equal(cat1[0].contextLimit, 1_000_000);
  // Context limit cache should already be warm with zero extra CLI calls
  assert.equal(await oc.getModelContextLimit("opencode-go/deepseek-v4"), 1_000_000);
  assert.equal(apiCalls, 1);

  // migrateSettings validates persisted modelCache cleanly
  const migrated = migrateSettings({
    modelCache: {
      antigravity: {
        key: "/usr/bin/agy",
        fetchedAt: 1700000000000,
        entries: [
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            group: "Models",
            efforts: ["low", "high", 42],
            contextLimit: 1048576,
            effortModelIds: { high: "gemini-4-neon-high" },
          },
          { bad: true },
        ],
      },
      broken: "not-an-object",
    },
  } as unknown as Record<string, unknown>);
  assert.equal(migrated.settings.modelCache?.antigravity?.entries.length, 1);
  assert.deepEqual(migrated.settings.modelCache?.antigravity?.entries[0].efforts, ["low", "high"]);
  assert.equal(migrated.settings.modelCache?.broken, undefined);
});

test("modelCatalog supports custom ProviderEffortConfig strategies without hardcoded engine IDs", () => {
  const customOptionStrategy: ProviderEffortConfig = {
    mode: "option",
    optionKey: "budget",
    defaultEfforts: ["low", "high"],
  };
  const customCfg = { binary: "custom-cli", model: "acme/alpha", options: { budget: "low" } };
  const catalog = [{ id: "acme/alpha", label: "Alpha", efforts: ["low", "high"] }];

  const state = resolveActiveModelState(
    "custom-engine",
    customCfg,
    "",
    catalog,
    customOptionStrategy
  );
  assert.equal(state.supportsEffort, true);
  assert.equal(state.effort, "low");

  applyEffortChoice(
    "custom-engine",
    customCfg,
    "",
    "high",
    catalog,
    customOptionStrategy
  );
  assert.equal(customCfg.options.budget, "high");

  const noneStrategy: ProviderEffortConfig = { mode: "none" };
  const noneState = resolveActiveModelState(
    "simple-engine",
    { binary: "simple", model: "basic-v1", options: {} },
    "",
    [{ id: "basic-v1", label: "Basic V1" }],
    noneStrategy
  );
  assert.equal(noneState.supportsEffort, false);
  assert.deepEqual(noneState.availableEfforts, []);

  // Codex option-based reasoningEffort supports ultra and persistent
  const codexCatalog = [
    {
      id: "gpt-6.3-astra",
      label: "GPT-6.3-Astra",
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      contextLimit: 272000,
    },
  ];
  const codexCfg = {
    binary: "codex",
    model: "gpt-6.3-astra",
    options: { reasoningEffort: "ultra", sandbox: "", profile: "" },
  };
  const codexState = resolveActiveModelState("codex", codexCfg, "", codexCatalog);
  assert.equal(codexState.supportsEffort, true);
  assert.equal(codexState.effort, "ultra");
  assert.deepEqual(codexState.availableEfforts, [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
  ]);
  applyEffortChoice("codex", codexCfg, "", "persistent", codexCatalog);
  assert.equal(codexCfg.options.reasoningEffort, "persistent");
});
