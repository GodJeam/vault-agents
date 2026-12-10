import { test } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, type StreamCallbacks } from "../src/core/types";
import {
  BINARY_MISS_CACHE_TTL_MS,
  buildAnydocArgs,
  chooseAttachmentMode,
  ensurePrivateTempDir,
  getAnydocTempDir,
  isExecutableFile,
  parseCmdNodeScript,
  parseSqliteChanges,
  restrictFilePermissions,
} from "../src/providers/base";
import { AntigravityRunner } from "../src/providers/antigravity/runner";
import { OpencodeRunner } from "../src/providers/opencode/runner";
import { HermesRunner } from "../src/providers/hermes/runner";
import {
  fetchDisplayedSessions,
  invalidateSessionListCache,
} from "../src/features/chat/sessionControls";
import type VaultAgentsPlugin from "../src/main";
import { createCollector, createMockHost } from "./helpers";

test("attachment budget and sqlite changes helpers behave correctly", () => {
  assert.equal(chooseAttachmentMode(100, 1000, 1000), "inline");
  assert.equal(chooseAttachmentMode(1001, 1000, 1000), "path");
  assert.equal(chooseAttachmentMode(100, 1000, 50), "path");
  assert.equal(parseSqliteChanges("0\n1\n"), 1);
  assert.equal(parseSqliteChanges("0"), 0);
  assert.equal(parseSqliteChanges(""), 0);
});

test("buildAnydocArgs only requests hosted OCR when enabled", () => {
  assert.deepEqual(
    buildAnydocArgs("/tmp/in.pdf", "/tmp/out.md", false),
    ["/tmp/in.pdf", "-o", "/tmp/out.md"]
  );
  assert.deepEqual(
    buildAnydocArgs("/tmp/in.pdf", "/tmp/out.md", true),
    ["/tmp/in.pdf", "--ocr", "hosted", "-o", "/tmp/out.md"]
  );
});

test("temp conversion directory and files are private", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX permissions only");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "vault-agents-perm-"));
  try {
    const dir = join(root, "cache");
    // Simulate a cache directory created by an older version with loose perms.
    await mkdir(dir, { recursive: true, mode: 0o755 });
    await ensurePrivateTempDir(dir);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);

    const file = join(dir, "converted.md");
    await writeFile(file, "# converted");
    await restrictFilePermissions(file);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI spawning never enables a shell and DB cleanup is not automatic", () => {
  const walkTs = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkTs(p));
      else if (p.endsWith(".ts")) out.push(p);
    }
    return out;
  };
  const providerFiles = walkTs(join(process.cwd(), "src", "providers"));
  assert.ok(providerFiles.length > 0);
  for (const file of providerFiles) {
    const src = readFileSync(file, "utf-8");
    assert.equal(/\bshell:\s*true\b/.test(src), false, `shell: true forbidden in ${file}`);
    assert.equal(/\buseShell\b/.test(src), false, `useShell forbidden in ${file}`);
  }

  const mainSrc = readFileSync(join(process.cwd(), "src/main.ts"), "utf-8");
  assert.equal(/pruneOversizedParts\?\.\(\)/.test(mainSrc), false);
});

test("execCli enforces timeout and terminates hanging processes", async () => {
  const host = createMockHost();
  const runner = new HermesRunner(host) as unknown as {
    execCli: (
      bin: string,
      args: string[],
      cwd?: string,
      env?: NodeJS.ProcessEnv,
      timeoutMs?: number
    ) => Promise<string>;
  };

  await assert.rejects(
    () =>
      runner.execCli(
        process.execPath,
        ["-e", "setTimeout(() => {}, 10000)"],
        undefined,
        undefined,
        150
      ),
    /timed out after 150ms/
  );
});

test("sqlEscape, parseHermesConfigModels, and context limit estimation work accurately", async () => {
  const host = createMockHost();
  const hermes = new HermesRunner(host);
  const agy = new AntigravityRunner(host);

  assert.equal(hermes.sqlEscape("O'Reilly's Note"), "O''Reilly''s Note");

  const parsedModels = hermes.parseHermesConfigModels(
    [
      "model:",
      "  provider: opencode-go",
      "  default: deepseek-v4.1-flash",
      "default_model: fallback-model",
    ].join("\n")
  );
  assert.deepEqual(parsedModels, ["deepseek-v4.1-flash", "fallback-model"]);

  assert.equal(
    await agy.getModelContextLimit("gemini-3.8-flash-high"),
    1_048_576
  );
  assert.equal(
    await agy.getModelContextLimit("claude-opus-5-5-high"),
    1_000_000
  );
  assert.equal(
    await agy.getModelContextLimit("claude-sonnet-4"),
    200_000
  );
  assert.equal(
    await agy.getModelContextLimit("deepseek-v4.1-flash"),
    1_000_000
  );
  assert.equal(await agy.getModelContextLimit("grok-4.7"), 500_000);
});

test("spawnJsonlStream decodes multi-byte UTF-8 split across chunks and calls onDone once", async () => {
  const host = createMockHost();
  const runner = new HermesRunner(host) as unknown as {
    spawnJsonlStream: (
      bin: string,
      args: string[],
      cwd: string | undefined,
      onLine: (line: string) => void,
      cb: StreamCallbacks
    ) => { abort: () => void };
  };

  const lines: string[] = [];
  const col = createCollector();
  // Write a 4-byte emoji (🚀 = F0 9F 9A 80) split across two separate stdout writes
  const script = [
    "const b = Buffer.from(JSON.stringify({ text: '🚀 Ciao' }) + '\\n', 'utf8');",
    "process.stdout.write(b.subarray(0, 11));",
    "setTimeout(() => process.stdout.write(b.subarray(11)), 20);",
  ].join(" ");

  await new Promise<void>((resolve) => {
    runner.spawnJsonlStream(
      process.execPath,
      ["-e", script],
      undefined,
      (line) => lines.push(line),
      {
        ...col.cb,
        onDone: (code) => {
          col.dones.push(code);
          resolve();
        },
      }
    );
  });

  assert.equal(col.dones.length, 1);
  assert.equal(col.dones[0], 0);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).text, "🚀 Ciao");
});

test("ensurePrivateTempDir rejects symlinks and parseCmdNodeScript handles %dp0% and %~dp0", async (t) => {
  assert.equal(
    parseCmdNodeScript('"%_prog%" "%dp0%\\node_modules\\pkg\\cli.js" %*', "C:\\npm"),
    join("C:\\npm", "node_modules", "pkg", "cli.js")
  );
  assert.equal(
    parseCmdNodeScript('node "%~dp0\\bin\\tool.mjs" %*', "C:\\npm"),
    join("C:\\npm", "bin", "tool.mjs")
  );

  if (process.platform === "win32") {
    t.skip("POSIX symlink check");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "vault-agents-sym-"));
  try {
    const target = join(root, "real");
    const link = join(root, "link");
    await mkdir(target);
    await symlink(target, link);
    await assert.rejects(() => ensurePrivateTempDir(link), /Unsafe temp directory|File exists/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isExecutableFile rejects directories and invalidateBinaryCache clears cached resolutions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vault-agents-exec-"));
  try {
    assert.equal(isExecutableFile(dir), false);
    assert.equal(isExecutableFile(join(dir, "does-not-exist")), false);
    assert.equal(isExecutableFile(process.execPath), true);

    const host = createMockHost();
    const runner = new HermesRunner(host) as unknown as {
      resolvedBinaries: Map<string, string | null>;
      resolveBinaryPath: (bin: string) => string;
      invalidateBinaryCache: () => void;
    };
    runner.resolveBinaryPath(process.execPath);
    assert.equal(runner.resolvedBinaries.has(process.execPath), true);
    runner.invalidateBinaryCache();
    assert.equal(runner.resolvedBinaries.size, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("execCli enforces maxOutputBytes and convertDocument enforces timeout and UID-scoped unique temp files", async () => {
  const host = createMockHost();
  const runner = new HermesRunner(host) as unknown as {
    execCli: (
      bin: string,
      args: string[],
      cwd?: string,
      env?: NodeJS.ProcessEnv,
      timeoutMs?: number,
      maxOutputBytes?: number
    ) => Promise<string>;
  };

  await assert.rejects(
    () =>
      runner.execCli(
        process.execPath,
        ["-e", "process.stdout.write('A'.repeat(2048))"],
        undefined,
        undefined,
        5000,
        512
      ),
    /exceeded maximum buffer size/
  );

  const anydocDir = getAnydocTempDir();
  if (typeof process.getuid === "function") {
    assert.ok(anydocDir.endsWith(`vault-agents-anydoc-${process.getuid()}`));
  }

  const root = await mkdtemp(join(tmpdir(), "vault-agents-anydoc-test-"));
  const createdOutputs: string[] = [];
  try {
    const samplePdf = join(root, "sample.pdf");
    await writeFile(samplePdf, "dummy pdf payload", "utf8");

    // 1. Hanging anydoc script must time out
    const hangScript = join(root, "hang-anydoc.mjs");
    await writeFile(
      hangScript,
      "#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n",
      "utf8"
    );
    await chmod(hangScript, 0o755);

    const hangHost = createMockHost({ anydocBinary: hangScript });
    const hangRunner = new HermesRunner(hangHost);
    await assert.rejects(
      () => hangRunner.convertDocument(samplePdf, 150),
      /anydoc timed out after 150ms/
    );

    // 2. Concurrent conversions of the same file must use unique temp inputs and succeed cleanly
    const okScript = join(root, "ok-anydoc.mjs");
    await writeFile(
      okScript,
      [
        "#!/usr/bin/env node",
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "const args = process.argv.slice(2);",
        "const input = args[0];",
        "const outIdx = args.indexOf('-o');",
        "const output = args[outIdx + 1];",
        "setTimeout(() => {",
        "  const content = readFileSync(input, 'utf8');",
        "  writeFileSync(output, '# Converted\\n' + content, 'utf8');",
        "}, 40);",
      ].join("\n"),
      "utf8"
    );
    await chmod(okScript, 0o755);

    const okHost = createMockHost({ anydocBinary: okScript });
    const okRunner = new HermesRunner(okHost);
    const [out1, out2] = await Promise.all([
      okRunner.convertDocument(samplePdf, 5000),
      okRunner.convertDocument(samplePdf, 5000),
    ]);
    createdOutputs.push(out1, out2);
    assert.equal(out1, out2);
    assert.match(readFileSync(out1, "utf8"), /# Converted\ndummy pdf payload/);

    // Verify no leftover temp input/output artifacts remain for this conversion
    const dirEntries = await readdir(anydocDir);
    const leftovers = dirEntries.filter(
      (f) => f.startsWith("in-") || f.startsWith("out-")
    );
    assert.equal(leftovers.length, 0, "temporary input/output files should be cleaned up");
  } finally {
    for (const p of new Set(createdOutputs)) {
      await rm(p, { force: true }).catch(() => {});
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("sqlEscape strips NUL bytes and OpencodeRunner backupSqliteDb handles WAL vacuum and fallback", async () => {
  const host = createMockHost();
  const oc = new OpencodeRunner(host);

  assert.equal(oc.sqlEscape("a\0b'c\0"), "ab''c");

  const root = await mkdtemp(join(tmpdir(), "vault-agents-bak-"));
  try {
    const dbPath = join(root, "opencode.db");
    const bakPath = dbPath + ".bak";
    await writeFile(dbPath, "SQLITE_DATA", "utf8");

    const runner = oc as unknown as {
      execSqlite: (db: string, sql: string) => Promise<string>;
      backupSqliteDb: (db: string, bak: string) => Promise<void>;
    };

    // 1. WAL-safe VACUUM INTO path
    let seenSql = "";
    runner.execSqlite = async (_db, sql) => {
      seenSql = sql;
      const m = sql.match(/VACUUM INTO '([^']+)'/);
      assert.ok(m, "expected VACUUM INTO SQL");
      await writeFile(m[1], "VACUUMED_SNAPSHOT", "utf8");
      return "";
    };
    await runner.backupSqliteDb(dbPath, bakPath);
    assert.match(seenSql, /^VACUUM INTO '/);
    assert.equal(readFileSync(bakPath, "utf8"), "VACUUMED_SNAPSHOT");

    // 2. Fallback to copyFile when sqlite3 fails
    runner.execSqlite = async () => {
      throw new Error("sqlite3 not found");
    };
    await runner.backupSqliteDb(dbPath, bakPath);
    assert.equal(readFileSync(bakPath, "utf8"), "SQLITE_DATA");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("BaseCliRunner caches negative binary lookups with TTL and sessionControls caches per-provider sessions", async () => {
  // 1. Negative binary lookup cache
  const missingBin = "vault-agents-nonexistent-binary-xyz-99999";
  const host = createMockHost({
    engines: {
      ...DEFAULT_SETTINGS.engines,
      hermes: { ...DEFAULT_SETTINGS.engines.hermes, binary: missingBin },
    },
  });
  const runner = new HermesRunner(host) as unknown as {
    resolvedBinaries: Map<string, string | null>;
    resolvedBinaryFailedAt: Map<string, number>;
    resolveBinaryPath: (bin: string) => string;
    isAvailable: () => boolean;
    invalidateBinaryCache: () => void;
  };

  assert.equal(runner.isAvailable(), false);
  assert.equal(runner.resolvedBinaries.get(missingBin), null);
  const firstFailedAt = runner.resolvedBinaryFailedAt.get(missingBin);
  assert.equal(typeof firstFailedAt, "number");

  // Second lookup within TTL hits cache without changing timestamp
  assert.equal(runner.resolveBinaryPath(missingBin), missingBin);
  assert.equal(runner.resolvedBinaryFailedAt.get(missingBin), firstFailedAt);

  // Expired miss entry re-checks and updates timestamp
  runner.resolvedBinaryFailedAt.set(
    missingBin,
    Date.now() - BINARY_MISS_CACHE_TTL_MS - 1000
  );
  assert.equal(runner.resolveBinaryPath(missingBin), missingBin);
  assert.ok((runner.resolvedBinaryFailedAt.get(missingBin) ?? 0) >= (firstFailedAt ?? 0));

  // invalidateBinaryCache clears both positive and negative caches
  runner.invalidateBinaryCache();
  assert.equal(runner.resolvedBinaries.size, 0);
  assert.equal(runner.resolvedBinaryFailedAt.size, 0);

  // 2. Per-provider session list cache, in-flight dedup, and unavailable provider skip
  let agyCalls = 0;
  let ocCalls = 0;
  let piCalls = 0;
  let agyTitle = "Initial AGY";

  const mockHistories: Record<string, Array<{ role: string; text: string; timestamp?: number }>> = {
    "pi-local-1": [
      { role: "user", text: "Saved local Pi prompt", timestamp: 2000 },
    ],
  };

  const mockPlugin = {
    settings: {
      pinned: [] as string[],
      sessionTitles: {} as Record<string, string>,
      sessionEngines: { "pi-local-1": "pi" } as Record<string, string>,
    },
    histories: mockHistories,
    getHistory(id: string) {
      return mockHistories[id] ?? [];
    },
    registry: {
      getAll() {
        return [
          {
            id: "antigravity",
            isAvailable: () => true,
            async listSessions() {
              agyCalls++;
              await new Promise((r) => setTimeout(r, 15));
              return [{ id: "agy-1", title: agyTitle, updated: 3000, engine: "antigravity" }];
            },
          },
          {
            id: "opencode",
            isAvailable: () => true,
            async listSessions() {
              ocCalls++;
              return [{ id: "oc-1", title: "OC Session", updated: 2500, engine: "opencode" }];
            },
          },
          {
            id: "pi",
            isAvailable: () => false,
            async listSessions() {
              piCalls++;
              return [];
            },
          },
        ];
      },
    },
  } as unknown as VaultAgentsPlugin;

  // Concurrent calls deduplicate in-flight queries and skip unavailable providers
  const [first, concurrent] = await Promise.all([
    fetchDisplayedSessions(mockPlugin, "", "antigravity"),
    fetchDisplayedSessions(mockPlugin, "", "antigravity"),
  ]);
  assert.equal(agyCalls, 1, "concurrent calls should share in-flight antigravity query");
  assert.equal(ocCalls, 1);
  assert.equal(piCalls, 0, "unavailable provider should not spawn listSessions()");
  assert.deepEqual(
    first.map((s) => s.id),
    ["agy-1", "oc-1", "pi-local-1"],
    "local Obsidian history for unavailable providers must still appear"
  );
  assert.equal(concurrent.length, 3);

  // Subsequent call within TTL reuses cache while applying live title/pin overrides
  mockPlugin.settings.sessionTitles = { "oc-1": "Renamed Locally" };
  mockPlugin.settings.pinned = ["oc-1"];
  const cached = await fetchDisplayedSessions(mockPlugin, "", "antigravity");
  assert.equal(agyCalls, 1);
  assert.equal(ocCalls, 1);
  assert.equal(cached[0].id, "oc-1");
  assert.equal(cached[0].title, "Renamed Locally");

  // Invalidating a single provider refreshes only that provider
  agyTitle = "Updated AGY";
  invalidateSessionListCache(mockPlugin, "antigravity");
  const partialRefresh = await fetchDisplayedSessions(mockPlugin, "", "antigravity");
  assert.equal(agyCalls, 2);
  assert.equal(ocCalls, 1, "unrelated provider should remain cached");
  assert.equal(partialRefresh.find((s) => s.id === "agy-1")?.title, "Updated AGY");

  // force: true refreshes all available providers
  await fetchDisplayedSessions(mockPlugin, "", "antigravity", { force: true });
  assert.equal(agyCalls, 3);
  assert.equal(ocCalls, 2);
  assert.equal(piCalls, 0);
});
