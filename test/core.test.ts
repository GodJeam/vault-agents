import { test } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SETTINGS, migrateSettings, type HistoryMap } from "../src/core/types";
import { ProviderRegistry } from "../src/core/registry";
import { isPermissionError } from "../src/core/permissionError";
import { redact } from "../src/core/redact";
import { pruneHistoryMap } from "../src/core/history";
import {
  AntigravityRunner,
  HermesRunner,
  OpencodeRunner,
  PiRunner,
  registerBuiltinProviders,
} from "../src/providers";
import {
  IT_TRANSLATIONS,
  hasTranslation,
  substitute,
  translate,
} from "../src/i18n";
import { createMockHost } from "./helpers";

test("migrateSettings migrates legacy flat fields into engines map", () => {
  const raw = {
    language: "it",
    engine: "opencode",
    binaryPath: "/custom/opencode",
    model: "anthropic/claude-sonnet-4",
    agent: "architect",
    antigravityBinary: "/custom/agy",
    antigravityModel: "claude-opus-5-5-high",
    antigravityEffort: "max",
    autoApprove: false,
    histories: {
      ses_1: [{ role: "user", text: "Hello" }],
    },
  };

  const { settings, histories } = migrateSettings(raw);

  assert.equal(settings.language, "it");
  assert.equal(settings.engine, "opencode");
  assert.equal(settings.autoApprove, false);
  assert.equal(settings.engines.opencode.binary, "/custom/opencode");
  assert.equal(settings.engines.opencode.model, "anthropic/claude-sonnet-4");
  assert.equal(settings.engines.opencode.options.agent, "architect");
  assert.equal(settings.engines.antigravity.binary, "/custom/agy");
  assert.equal(settings.engines.antigravity.model, "claude-opus-5-5-high");
  assert.equal(settings.engines.antigravity.options.effort, "max");
  assert.equal(histories.ses_1.length, 1);
});

test("DEFAULT_SETTINGS ships secure defaults", () => {
  assert.equal(DEFAULT_SETTINGS.autoApprove, false);
  assert.equal(DEFAULT_SETTINGS.anydocEnabled, false);
  assert.equal(DEFAULT_SETTINGS.anydocHostedOcr, false);
  assert.equal(DEFAULT_SETTINGS.dbAutoCleanup, false);
  assert.equal(DEFAULT_SETTINGS.saveHistory, true);
  assert.equal(DEFAULT_SETTINGS.historyMaxSessions, 50);
  assert.equal(DEFAULT_SETTINGS.historyMaxBytes, 5_000_000);

  // A missing setting must fall back to the secure default...
  assert.equal(migrateSettings({}).settings.autoApprove, false);
  // ...while an explicit user choice is preserved.
  assert.equal(migrateSettings({ autoApprove: true }).settings.autoApprove, true);
});

test("pruneHistoryMap keeps active/pinned sessions and enforces limits", () => {
  const entry = (text: string, timestamp: number) => [
    { role: "user" as const, text, timestamp },
  ];
  const histories: HistoryMap = {
    active: entry("a", 10),
    pinned: entry("b", 20),
    older: entry("c", 30),
    newest: entry("d", 40),
  };

  const pruned = pruneHistoryMap(histories, {
    maxSessions: 3,
    maxBytes: 0,
    keepIds: ["active", "pinned"],
  });
  assert.deepEqual(Object.keys(pruned).sort(), [
    "active",
    "newest",
    "pinned",
  ]);

  // keepIds survive even when they alone exceed the configured limits.
  const keepOnly = pruneHistoryMap(histories, {
    maxSessions: 1,
    maxBytes: 1,
    keepIds: ["active", "pinned"],
  });
  assert.deepEqual(Object.keys(keepOnly).sort(), ["active", "pinned"]);

  // Byte limit drops sessions that do not fit.
  const tiny = pruneHistoryMap(histories, {
    maxSessions: 10,
    maxBytes: 1,
    keepIds: [],
  });
  assert.deepEqual(tiny, {});
});

test("isPermissionError detects actionable permission failures only", () => {
  assert.equal(isPermissionError("permission denied"), true);
  assert.equal(isPermissionError("Permission required to run this tool"), true);
  assert.equal(isPermissionError("This tool requires approval"), true);
  assert.equal(isPermissionError("auto-approve is disabled"), true);
  assert.equal(isPermissionError("access denied"), true);
  assert.equal(isPermissionError("command blocked by policy"), true);
  assert.equal(isPermissionError("denied by user"), true);
  assert.equal(isPermissionError("network timeout"), false);
  assert.equal(isPermissionError("model not found"), false);
  assert.equal(isPermissionError(""), false);
});

test("redact masks known credentials without touching normal text", () => {
  assert.equal(
    redact("request failed with sk-1234567890abcdef"),
    "request failed with sk-[REDACTED]"
  );
  assert.equal(
    redact("Authorization: Bearer abcdefgh12345"),
    "Authorization: Bearer [REDACTED]"
  );
  assert.equal(redact("api_key=supersecret123"), "api_key=[REDACTED]");
  assert.equal(redact("password: hunter2!"), "password: [REDACTED]");
  assert.equal(
    redact("ghp_abcdefghijklmnopqrstuvwxyz0123456789"),
    "gh*_[REDACTED]"
  );
  assert.equal(
    redact("https://user:pass123@example.com/x"),
    "https://user:[REDACTED]@example.com/x"
  );
  // Normal prose must survive untouched.
  assert.equal(redact("token usage: 500"), "token usage: 500");
  assert.equal(redact("network timeout"), "network timeout");
  assert.equal(
    redact(new Error("failed with sk-1234567890abcdef")).includes(
      "sk-[REDACTED]"
    ),
    true
  );
});

test("substitute leaves $0 untouched and replaces numbered placeholders", () => {
  assert.equal(substitute("$1 ($0.00)", "X"), "X ($0.00)");
  assert.equal(substitute("$1 and $2", "a", "b"), "a and b");
});

test("migrateSettings rejects malformed untrusted data", () => {
  const { settings, histories } = migrateSettings({
    language: "de",
    engine: {},
    autoApprove: "yes",
    anydocEnabled: 1,
    anydocBinary: "   ",
    anydocHostedOcr: "true",
    sessionId: 123,
    sessionEngines: { ses_1: "opencode", ses_2: 42, ses_3: "" },
    pinned: ["a", "a", 3, " b "],
    prompts: [
      { name: "ok", text: "hello" },
      { name: "", text: "x" },
      { name: "bad", text: 5 },
      null,
    ],
    dbCleanupMaxMB: -5,
    dbCleanupAgeDays: 9999,
    maxAttachMB: 1e9,
    historyMaxSessions: 0,
    historyMaxBytes: -1,
    engines: {
      opencode: {
        binary: 42,
        model: 7,
        options: { agent: "build", bad: 5 },
      },
      unknown: "x",
    },
    histories: {
      ses_1: [
        { role: "user", text: "hi", timestamp: "yesterday" },
        { role: "system", text: "nope" },
        {
          role: "assistant",
          text: "ok",
          tokens: { input: 10, output: "x", cache: { read: 5 } },
          cost: "free",
        },
        "junk",
      ],
      ses_bad: "nope",
      ses_empty: [],
    },
  } as unknown as Record<string, unknown>);

  assert.equal(settings.language, "en");
  assert.equal(settings.engine, "antigravity");
  assert.equal(settings.autoApprove, false);
  assert.equal(settings.anydocEnabled, false);
  assert.equal(settings.anydocBinary, "anydoc");
  assert.equal(settings.anydocHostedOcr, false);
  assert.equal(settings.sessionId, "");
  assert.deepEqual(settings.sessionEngines, {
    ses_1: "opencode",
    ses_3: "",
  });
  assert.deepEqual(settings.pinned, ["a", "b"]);
  assert.equal(settings.prompts.length, 1);
  assert.equal(settings.prompts[0].name, "ok");
  assert.equal(settings.dbCleanupMaxMB, 1);
  assert.equal(settings.dbCleanupAgeDays, 365);
  assert.equal(settings.maxAttachMB, 500);
  assert.equal(settings.historyMaxSessions, 1);
  assert.equal(settings.historyMaxBytes, 1_048_576);
  assert.equal(settings.engines.opencode.binary, "opencode");
  assert.equal(
    settings.engines.opencode.model,
    "opencode-go/deepseek-v4.1-flash"
  );
  assert.equal(settings.engines.opencode.options.agent, "build");
  assert.equal(settings.engines.opencode.options.bad, undefined);
  assert.equal(settings.engines.unknown, undefined);

  assert.equal(histories.ses_1.length, 2);
  assert.equal(histories.ses_1[0].role, "user");
  assert.equal(histories.ses_1[0].timestamp, undefined);
  const assistant = histories.ses_1[1];
  assert.equal(assistant.role, "assistant");
  if (assistant.role === "assistant") {
    assert.equal(assistant.tokens?.input, 10);
    assert.equal(assistant.tokens?.output, undefined);
    assert.equal(assistant.tokens?.cache?.read, 5);
    assert.equal(assistant.cost, undefined);
  }
  assert.equal(histories.ses_bad, undefined);
  assert.equal(histories.ses_empty, undefined);
});

test("ProviderRegistry resolves session-specific provider cleanly", () => {
  const host = createMockHost();
  const agy = new AntigravityRunner(host);
  const oc = new OpencodeRunner(host);
  const reg = new ProviderRegistry();
  reg.register(oc);
  reg.register(agy);

  assert.equal(reg.getDescriptors().length, 2);
  assert.equal(reg.resolveProvider("antigravity").id, "antigravity");
  assert.equal(
    reg.resolveProvider("antigravity", "ses_123", { ses_123: "opencode" }).id,
    "opencode"
  );
  assert.equal(reg.resolveProvider("unknown-engine").id, "opencode");
});

test("redact masks JSON credentials and additional provider prefixes", () => {
  assert.equal(
    redact('{"apiKey": "my-secret-value-123"}'),
    '{"apiKey": "[REDACTED]"}'
  );
  assert.equal(
    redact("failed with xai-1234567890abcdef and gsk_1234567890abcdef and hf_1234567890abcdef"),
    "failed with xai-[REDACTED] and gsk_[REDACTED] and hf_[REDACTED]"
  );
});

test("i18n dictionary maintains EN/IT parity, placeholder consistency, and prototype safety", () => {
  const entries = Object.entries(IT_TRANSLATIONS);
  assert.ok(entries.length > 200);

  for (const [en, it] of entries) {
    assert.ok(en.trim().length > 0, "English key must be non-empty");
    assert.ok(it.trim().length > 0, `Italian translation missing for: ${en}`);
    const enPlaceholders = [...en.matchAll(/\$[1-9]\d*/g)].map((m) => m[0]).sort();
    const itPlaceholders = [...it.matchAll(/\$[1-9]\d*/g)].map((m) => m[0]).sort();
    assert.deepEqual(
      itPlaceholders,
      enPlaceholders,
      `Placeholder mismatch for key "${en}" -> "${it}"`
    );
  }

  // Prototype keys must never resolve to Object.prototype functions
  for (const key of ["constructor", "toString", "valueOf", "__proto__"]) {
    assert.equal(hasTranslation(key), false);
    assert.equal(translate("it", key), key);
  }

  // All provider descriptor descriptions & option labels must have IT translations
  const host = createMockHost();
  const runners = [
    new AntigravityRunner(host),
    new OpencodeRunner(host),
    new HermesRunner(host),
    new PiRunner(host),
  ];
  for (const r of runners) {
    const d = r.descriptor;
    assert.equal(hasTranslation(d.binaryDesc), true, `missing binaryDesc translation for ${r.id}`);
    assert.equal(hasTranslation(d.modelDesc), true, `missing modelDesc translation for ${r.id}`);
    for (const opt of d.options) {
      assert.equal(hasTranslation(opt.label), true, `missing option label translation: ${opt.label}`);
      assert.equal(hasTranslation(opt.desc), true, `missing option desc translation: ${opt.desc}`);
      if (opt.placeholder) {
        assert.equal(
          hasTranslation(opt.placeholder),
          true,
          `missing option placeholder translation: ${opt.placeholder}`
        );
      }
      for (const ch of opt.choices ?? []) {
        assert.equal(hasTranslation(ch.label), true, `missing choice label translation: ${ch.label}`);
      }
    }
  }

  // Verify every single-literal t("...") call across src/ has an IT translation
  const walkTs = (dir: string): string[] => {
    const res: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) res.push(...walkTs(p));
      else if (p.endsWith(".ts")) res.push(p);
    }
    return res;
  };
  for (const file of walkTs("src")) {
    if (file.endsWith(join("i18n", "index.ts"))) continue;
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:\.|\b)t\(\s*"([^"\\\n]+)"\s*\)/g)) {
      const key = m[1];
      assert.equal(
        hasTranslation(key),
        true,
        `Missing IT translation for literal "${key}" in ${file}`
      );
    }
  }
});

test("registerBuiltinProviders registers all built-in providers with valid effortConfig descriptors", () => {
  const host = createMockHost();
  const registry = new ProviderRegistry();
  registerBuiltinProviders(registry, host);

  const ids = registry.getAvailableIds().sort();
  assert.deepEqual(ids, ["antigravity", "hermes", "opencode", "pi"]);

  for (const provider of registry.getAll()) {
    assert.ok(provider.descriptor.effortConfig, `${provider.id} must declare effortConfig`);
    assert.ok(
      ["model-suffix", "hash-variant", "option", "none"].includes(
        provider.descriptor.effortConfig!.mode
      ),
      `${provider.id} has valid effortConfig.mode`
    );
  }
});
