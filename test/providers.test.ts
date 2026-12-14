import { test } from "node:test";
import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SETTINGS, type HistoryMap, type StreamCallbacks } from "../src/core/types";
import { MAX_STREAM_LINE_BYTES } from "../src/providers/base";
import {
  AntigravityRunner,
  isAntigravityEffortLockedModel,
  parseAntigravityModelsOutput,
} from "../src/providers/antigravity/runner";
import { OpencodeRunner } from "../src/providers/opencode/runner";
import { HermesRunner } from "../src/providers/hermes/runner";
import { PiRunner } from "../src/providers/pi/runner";
import {
  CodexRunner,
  parseCodexAppServerModels,
  parseCodexModelsCache,
} from "../src/providers/codex/runner";
import { createCollector, createMockHost } from "./helpers";

test("Runners only pass auto-approve flags when explicitly enabled", () => {
  const safeHost = createMockHost({ autoApprove: false });
  const safeOc = new OpencodeRunner(safeHost).buildArgs({
    prompt: "Hello",
    fileAttachments: [],
  });
  assert.equal(safeOc.includes("--auto"), false);

  const safeAgy = new AntigravityRunner(safeHost).buildArgs({
    prompt: "Hello",
    fileAttachments: [],
  });
  assert.equal(safeAgy.includes("--dangerously-skip-permissions"), false);

  const safeHermes = new HermesRunner(safeHost).buildArgs({
    prompt: "Hello",
    fileAttachments: [],
    sessionId: "",
  });
  assert.equal(safeHermes.includes("--yolo"), false);

  const safeCodex = new CodexRunner(safeHost).buildArgs({
    prompt: "Hello",
    fileAttachments: [],
    sessionId: "",
  });
  assert.equal(safeCodex.includes("--dangerously-bypass-approvals-and-sandbox"), false);
  assert.equal(safeCodex.includes("-s"), true);

  const autoHost = createMockHost({ autoApprove: true });
  assert.equal(
    new OpencodeRunner(autoHost)
      .buildArgs({ prompt: "Hello", fileAttachments: [] })
      .includes("--auto"),
    true
  );
  assert.equal(
    new AntigravityRunner(autoHost)
      .buildArgs({ prompt: "Hello", fileAttachments: [] })
      .includes("--dangerously-skip-permissions"),
    true
  );
  assert.equal(
    new HermesRunner(autoHost)
      .buildArgs({ prompt: "Hello", fileAttachments: [], sessionId: "" })
      .includes("--yolo"),
    true
  );
  assert.equal(
    new CodexRunner(autoHost)
      .buildArgs({ prompt: "Hello", fileAttachments: [], sessionId: "" })
      .includes("--dangerously-bypass-approvals-and-sandbox"),
    true
  );
});

test("AntigravityRunner parses sample-stream.ndjson fixture accurately", () => {
  const host = createMockHost();
  const runner = new AntigravityRunner(host);
  const col = createCollector();
  const streamState = { accumulatedText: "" };

  const fixturePath = join(
    process.cwd(),
    "test/fixtures/antigravity/sample-stream.ndjson"
  );
  const lines = readFileSync(fixturePath, "utf-8").split("\n").filter(Boolean);

  for (const line of lines) {
    runner.handleLine(line, col.cb, streamState);
  }

  assert.equal(col.sessions[0], "0da89d6e-47ea-4d39-aa41-2bd0aa103371");
  assert.equal(col.reasonings.length, 1);
  assert.equal(col.reasonings[0].text, "Analyzing vault structure...");
  assert.equal(col.steps.length, 2);
  assert.equal(col.steps[0].state, "running");
  assert.equal(col.steps[0].title, "Read Note.md");
  assert.equal(col.steps[1].state, "completed");
  assert.equal(col.steps[1].output, "Note content");

  // Incremental delta + final synchronized response
  assert.equal(col.texts.length, 3);
  assert.equal(col.texts[0].text, "Here is the summary ");
  assert.equal(col.texts[1].text, "Here is the summary of the note.");
  assert.equal(col.texts[2].text, "Here is the complete summary of the note.");

  assert.equal(col.finishes.length, 1);
  assert.deepEqual(col.finishes[0].tokens, {
    total: 1500,
    input: 1200,
    output: 200,
    reasoning: 100,
  });
  assert.equal(col.finishes[0].cost, 0);
});

test("OpencodeRunner parses sample-stream.ndjson fixture accurately", () => {
  const host = createMockHost();
  const runner = new OpencodeRunner(host);
  const col = createCollector();

  const fixturePath = join(
    process.cwd(),
    "test/fixtures/opencode/sample-stream.ndjson"
  );
  const lines = readFileSync(fixturePath, "utf-8").split("\n").filter(Boolean);

  for (const line of lines) {
    runner.handleLine(line, col.cb);
  }

  assert.equal(col.sessions[0], "ses_abc12345");
  assert.equal(col.reasonings.length, 1);
  assert.equal(col.reasonings[0].text, "Planning the steps...");
  assert.equal(col.steps.length, 2);
  assert.equal(col.steps[0].state, "running");
  assert.equal(col.steps[1].state, "completed");
  assert.equal(col.texts.length, 1);
  assert.equal(col.texts[0].text, "Operation completed successfully.");
  assert.equal(col.finishes.length, 1);
  assert.equal(col.finishes[0].tokens?.total, 850);
  assert.equal(col.finishes[0].cost, 0.0025);
});

test("Runners handle non-JSON, errors, and oversized lines safely", () => {
  const host = createMockHost();
  const agy = new AntigravityRunner(host);
  const oc = new OpencodeRunner(host);
  const col = createCollector();

  agy.handleLine("plain stderr/stdout warning", col.cb);
  assert.equal(col.raws.length, 1);
  assert.match(col.raws[0], /plain stderr\/stdout warning/);

  const agyErr = JSON.stringify({
    event: "error",
    error: { message: "Quota exceeded" },
  });
  agy.handleLine(agyErr, col.cb);
  assert.equal(col.errors.at(-1), "Quota exceeded");

  const ocErr = JSON.stringify({
    type: "error",
    error: { data: { message: "Invalid model" } },
  });
  oc.handleLine(ocErr, col.cb);
  assert.equal(col.errors.at(-1), "Invalid model");

  const huge = "x".repeat(20_000_005);
  oc.handleLine(huge, col.cb);
  assert.match(col.raws.at(-1) ?? "", /\[omitted event of 20000005 bytes\]/);
});

test("AntigravityRunner respects autoApprove, effort, and sessionId", () => {
  const hostSafe = createMockHost({
    autoApprove: false,
    sessionId: "global-uuid-1111",
    antigravityModel: "gemini-3.8-flash-high",
    antigravityEffort: "high",
  });
  const agySafe = new AntigravityRunner(hostSafe);

  const argsNoApprove = agySafe.buildArgs({
    prompt: "Hello",
    fileAttachments: [],
    // Empty per-view session should NOT inherit global sessionId
    sessionId: "",
  });
  assert.equal(argsNoApprove.includes("--dangerously-skip-permissions"), false);
  assert.equal(argsNoApprove.includes("--conversation"), false);
  // Model already ends with -high
  assert.equal(argsNoApprove.includes("--effort"), false);

  const hostAuto = createMockHost({
    autoApprove: true,
    antigravityModel: "custom-model-without-suffix",
    antigravityEffort: "xhigh",
  });
  const agyAuto = new AntigravityRunner(hostAuto);
  const argsAuto = agyAuto.buildArgs({
    prompt: "Hello",
    fileAttachments: [],
    sessionId: "view-uuid-2222",
  });
  assert.equal(argsAuto.includes("--dangerously-skip-permissions"), true);
  const convIdx = argsAuto.indexOf("--conversation");
  assert.ok(convIdx >= 0);
  assert.equal(argsAuto[convIdx + 1], "view-uuid-2222");
  const effortIdx = argsAuto.indexOf("--effort");
  assert.ok(effortIdx >= 0);
  assert.equal(argsAuto[effortIdx + 1], "xhigh");
});

test("AntigravityRunner.getUsageStats filters time windows", async () => {
  const now = Date.now();
  const twoHoursAgo = now - 2 * 3600 * 1000;
  const threeDaysAgo = now - 3 * 24 * 3600 * 1000;
  const twentyDaysAgo = now - 20 * 24 * 3600 * 1000;

  const histories: HistoryMap = {
    "0da89d6e-47ea-4d39-aa41-2bd0aa103371": [
      {
        role: "assistant",
        text: "a",
        tokens: { input: 100, output: 50 },
        timestamp: twoHoursAgo,
      },
      {
        role: "assistant",
        text: "b",
        tokens: { input: 200, output: 100 },
        timestamp: threeDaysAgo,
      },
      {
        role: "assistant",
        text: "c",
        tokens: { input: 400, output: 200 },
        timestamp: twentyDaysAgo,
      },
    ],
    ses_opencode_untagged: [
      {
        role: "assistant",
        text: "oc",
        tokens: { input: 9999, output: 9999 },
        timestamp: twoHoursAgo,
      },
    ],
  };

  const host = createMockHost({ sessionEngines: {} }, histories);
  const agy = new AntigravityRunner(host);
  const stats = await agy.getUsageStats();

  assert.equal(stats.h5.input, 100);
  assert.equal(stats.week.input, 300);
  assert.equal(stats.month.input, 700);
});

test("OpencodeRunner.buildArgs resolves relative fileAttachments", () => {
  const host = createMockHost();
  const oc = new OpencodeRunner(host);
  const args = oc.buildArgs({
    prompt: "Summarize",
    fileAttachments: ["Docs/Lecture 1.pdf", "/tmp/already-abs.md"],
  });
  const firstFileIdx = args.indexOf("--file");
  assert.ok(firstFileIdx >= 0);
  assert.equal(args[firstFileIdx + 1], join("/mock/vault", "Docs/Lecture 1.pdf"));
  const secondFileIdx = args.indexOf("--file", firstFileIdx + 1);
  assert.ok(secondFileIdx >= 0);
  assert.equal(args[secondFileIdx + 1], "/tmp/already-abs.md");
});

test("OpencodeRunner intercepts question tool and extracts tool titles", () => {
  const host = createMockHost({ language: "en" });
  const oc = new OpencodeRunner(host);
  const col = createCollector();

  // 1. step_start emits live activity
  oc.handleLine(
    JSON.stringify({
      type: "step_start",
      sessionID: "ses_q123",
      part: { type: "step-start", id: "prt_1" },
    }),
    col.cb
  );
  assert.equal(col.activities.at(-1), "Analyzing and planning...");

  // 2. read tool_use with raw title "read" extracts basename from filePath
  oc.handleLine(
    JSON.stringify({
      type: "tool_use",
      sessionID: "ses_q123",
      part: {
        id: "prt_read",
        callID: "call_read",
        type: "tool",
        tool: "read",
        state: {
          status: "completed",
          title: "read",
          input: { filePath: "/mock/vault/Notes/Architecture.md" },
          time: { start: 1000, end: 1250 },
        },
      },
    }),
    col.cb
  );
  assert.equal(col.steps.length, 1);
  assert.equal(col.steps[0].title, "Architecture.md");
  assert.equal(col.steps[0].durationMs, 250);

  // 3. question tool_use (cancelled by opencode run CLI) is intercepted cleanly
  oc.handleLine(
    JSON.stringify({
      type: "tool_use",
      sessionID: "ses_q123",
      part: {
        id: "prt_q",
        callID: "call_q",
        type: "tool",
        tool: "question",
        state: {
          status: "error",
          input: {
            questions: [
              {
                header: "Format",
                question: "How would you like the summary formatted?",
                options: [
                  { label: "Bullet points", description: "Concise and quick" },
                  { label: " Narrative ", description: "Detailed explanation" },
                ],
                multiple: false,
              },
            ],
          },
          error: "The question couldn't be shown to the user in this client.",
        },
      },
    }),
    col.cb
  );

  assert.equal(col.questions.length, 1);
  assert.equal(col.questions[0].length, 1);
  assert.equal(col.questions[0][0].header, "Format");
  assert.equal(
    col.questions[0][0].question,
    "How would you like the summary formatted?"
  );
  assert.equal(col.questions[0][0].options.length, 2);
  assert.equal(col.questions[0][0].options[0].label, "Bullet points");
  assert.equal(col.steps.at(-1)?.state, "completed"); // error suppressed!
  assert.equal(col.activities.at(-1), "Waiting for your answer...");
});

test("AntigravityRunner intercepts ask_question and deduplicates", () => {
  const host = createMockHost({ language: "en" });
  const agy = new AntigravityRunner(host);
  const col = createCollector();
  const streamState = { accumulatedText: "" };

  const askEvent = (state: string) =>
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "uuid-ask-1",
        step_index: 5,
        step_type: "tool",
        state,
        tool_name: "ask_question",
        tool_info: {
          name: "ask_question",
          parameters: {
            questions: [
              {
                question: "Which sections should be included?",
                options: ["Introduction", "Practical examples"],
                is_multi_select: true,
              },
            ],
          },
        },
      },
    });

  agy.handleLine(askEvent("RUNNING"), col.cb, streamState);
  agy.handleLine(askEvent("DONE"), col.cb, streamState);

  assert.equal(col.questions.length, 1); // deduplicated!
  assert.equal(
    col.questions[0][0].question,
    "Which sections should be included?"
  );
  assert.equal(col.questions[0][0].multiple, true);
  assert.deepEqual(
    col.questions[0][0].options.map((o) => o.label),
    ["Introduction", "Practical examples"]
  );
  assert.equal(col.steps.at(-1)?.state, "completed");
});

test("Runners compute total tokens and read history fallback", async () => {
  const histories: HistoryMap = {
    ses_hist_ctx: [
      {
        role: "assistant",
        text: "Saved response",
        tokens: {
          input: 2400,
          output: 120,
          reasoning: 50,
          cache: { read: 150000, write: 0 },
        },
        cost: 0.0012,
      },
    ],
  };
  const host = createMockHost(
    { binaryPath: "/nonexistent/opencode" },
    histories
  );
  const oc = new OpencodeRunner(host);
  const agy = new AntigravityRunner(host);
  const col = createCollector();

  // OpenCode step_finish without tokens.total
  oc.handleLine(
    JSON.stringify({
      type: "step_finish",
      sessionID: "ses_hist_ctx",
      part: {
        type: "step-finish",
        tokens: {
          input: 300,
          output: 100,
          reasoning: 50,
          cache: { read: 1000, write: 0 },
        },
        cost: 0.0005,
      },
    }),
    col.cb
  );
  assert.equal(col.finishes.at(-1)?.tokens?.total, 450);

  // Antigravity result without usage.total_tokens
  agy.handleLine(
    JSON.stringify({
      event: "result",
      result: {
        response: "Ok",
        usage: {
          input_tokens: 500,
          output_tokens: 150,
          thinking_tokens: 50,
        },
      },
    }),
    col.cb
  );
  assert.equal(col.finishes.at(-1)?.tokens?.total, 700);

  // getSessionTokens falls back to saved history (including cache.read)
  const ctxTokens = await oc.getSessionTokens("ses_hist_ctx");
  assert.equal(ctxTokens.input, 152400);
  assert.equal(ctxTokens.output, 120);
});

test("HermesRunner parses sample-stream.ndjson and builds CLI args", () => {
  const host = createMockHost({
    autoApprove: true,
    engines: {
      hermes: {
        binary: "hermes",
        model: "deepseek-v4.1-flash",
        options: { provider: "custom", reasoning: "medium" },
      },
    },
  });
  const runner = new HermesRunner(host);
  const col = createCollector();

  const newArgs = runner.buildArgs({
    prompt: "Inspect repo",
    fileAttachments: [],
  });
  assert.equal(newArgs[0], "chat");
  assert.ok(newArgs.includes("--format"));
  assert.ok(newArgs.includes("--yolo"));
  assert.equal(newArgs[newArgs.indexOf("--model") + 1], "deepseek-v4.1-flash");
  assert.equal(newArgs[newArgs.indexOf("--provider") + 1], "custom");
  assert.equal(newArgs[newArgs.indexOf("--reasoning") + 1], "medium");

  // Resume forwards the same per-run overrides; Hermes accepts them on
  // resumed sessions (CLI args win over the stored session config).
  const resumeArgs = runner.buildArgs({
    prompt: "Inspect repo",
    fileAttachments: [],
    sessionId: "hermes-sess-001",
  });
  assert.equal(resumeArgs[0], "chat");
  assert.ok(resumeArgs.includes("--format"));
  assert.equal(resumeArgs[resumeArgs.indexOf("--resume") + 1], "hermes-sess-001");
  assert.equal(resumeArgs.includes("--yolo"), true);
  assert.equal(resumeArgs[resumeArgs.indexOf("--model") + 1], "deepseek-v4.1-flash");
  assert.equal(resumeArgs[resumeArgs.indexOf("--provider") + 1], "custom");
  assert.equal(resumeArgs[resumeArgs.indexOf("--reasoning") + 1], "medium");

  const fixturePath = join(
    process.cwd(),
    "test/fixtures/hermes/sample-stream.ndjson"
  );
  const lines = readFileSync(fixturePath, "utf-8").split("\n").filter(Boolean);
  const state = { accumulatedText: "", activeToolSteps: new Map() };
  for (const line of lines) {
    runner.handleLine(line, col.cb, state);
  }

  assert.equal(col.sessions[0], "hermes-sess-001");
  assert.equal(col.reasonings[0].text, "Evaluating repository structure...");
  assert.equal(col.steps.length, 2);
  assert.equal(col.steps[0].state, "running");
  assert.equal(col.steps[0].title, "ls -la");
  assert.equal(col.steps[1].state, "completed");
  assert.equal(col.steps[1].durationMs, 400);
  assert.equal(
    col.texts.at(-1)?.text,
    "I inspected the directory and found README.md."
  );
  assert.equal(col.finishes.length, 1);
  assert.equal(col.finishes[0].tokens?.total, 1060);
  assert.equal(col.finishes[0].cost, 0.0018);
});

test("PiRunner parses sample-stream.ndjson and builds CLI args", () => {
  const host = createMockHost();
  const runner = new PiRunner(host);
  const col = createCollector();

  const args = runner.buildArgs({
    prompt: "Check config",
    fileAttachments: [],
    sessionId: "pi-sess-001",
  });
  assert.ok(args.includes("--print"));
  assert.equal(args[args.indexOf("--mode") + 1], "json");
  assert.equal(args[args.indexOf("--session") + 1], "pi-sess-001");

  const fixturePath = join(
    process.cwd(),
    "test/fixtures/pi/sample-stream.ndjson"
  );
  const lines = readFileSync(fixturePath, "utf-8").split("\n").filter(Boolean);
  const state = {
    accumulatedText: "",
    accumulatedReasoning: "",
    toolTitles: new Map(),
  };
  for (const line of lines) {
    runner.handleLine(line, col.cb, state);
  }

  assert.equal(col.sessions[0], "pi-sess-001");
  assert.equal(col.reasonings[0].text, "Reading configuration file...");
  assert.equal(col.steps.length, 2);
  assert.equal(col.steps[0].state, "running");
  assert.equal(col.steps[0].title, "Config.md");
  assert.equal(col.steps[1].state, "completed");
  assert.equal(col.texts.at(-1)?.text, "Configuration is valid.");
  assert.equal(col.finishes.length, 1);
  assert.equal(col.finishes[0].tokens?.total, 680);
  assert.equal(col.finishes[0].cost, 0.0015);
});

test("Mock CLI Simulator executes end-to-end with runners", async () => {
  const mockCliPath = join(process.cwd(), "test/mock-cli.mjs");
  const host = createMockHost({
    engines: {
      hermes: {
        binary: mockCliPath,
        model: "deepseek-v4.1-flash",
        options: { provider: "opencode-go", reasoning: "medium" },
      },
    },
  });
  const hermes = new HermesRunner(host);
  const version = await hermes.getVersion();
  assert.match(version, /hermes-mock 1\.0\.0/);

  const col = createCollector();
  await new Promise<void>((resolve) => {
    hermes.runStream(
      { prompt: "Hello mock", fileAttachments: [], cwd: process.cwd() },
      {
        ...col.cb,
        onDone: (code) => {
          col.dones.push(code);
          resolve();
        },
      }
    );
  });

  assert.equal(col.dones[0], 0);
  assert.equal(col.sessions[0], "hermes-sess-001");
  assert.equal(
    col.texts.at(-1)?.text,
    "I inspected the directory and found README.md."
  );

  // PiRunner dynamically queries `--list-models`
  const hostPi = createMockHost({
    engines: {
      pi: {
        binary: mockCliPath,
        model: "",
        options: { provider: "" },
      },
    },
  });
  const pi = new PiRunner(hostPi);
  const piModels = await pi.listModels(true);
  assert.ok(piModels.length > 0);
});

test("Runners accumulate multi-part text and reasoning without overwriting", () => {
  const host = createMockHost();
  const oc = new OpencodeRunner(host);
  const ocState = { textParts: new Map<string, string>(), reasoningParts: new Map<string, string>() };
  const ocCol = createCollector();

  oc.handleLine(
    JSON.stringify({ type: "reasoning", sessionID: "ses_1", part: { id: "r1", type: "reasoning", text: "Step 1 thought" } }),
    ocCol.cb,
    ocState
  );
  oc.handleLine(
    JSON.stringify({ type: "text", sessionID: "ses_1", part: { id: "p1", type: "text", text: "Checking file..." } }),
    ocCol.cb,
    ocState
  );
  oc.handleLine(
    JSON.stringify({ type: "reasoning", sessionID: "ses_1", part: { id: "r2", type: "reasoning", text: "Step 2 thought" } }),
    ocCol.cb,
    ocState
  );
  oc.handleLine(
    JSON.stringify({ type: "text", sessionID: "ses_1", part: { id: "p2", type: "text", text: "All done." } }),
    ocCol.cb,
    ocState
  );

  assert.equal(ocCol.texts.at(-1)?.text, "Checking file...\n\nAll done.");
  assert.equal(ocCol.reasonings.at(-1)?.text, "Step 1 thought\n\nStep 2 thought");

  const agy = new AntigravityRunner(host);
  const agyState = { accumulatedText: "", reasoningParts: new Map<string, string>() };
  const agyCol = createCollector();
  agy.handleLine(
    JSON.stringify({ event: "step_update", step_update: { step_index: 1, thought: "First" } }),
    agyCol.cb,
    agyState
  );
  agy.handleLine(
    JSON.stringify({ event: "step_update", step_update: { step_index: 3, thought: "Second" } }),
    agyCol.cb,
    agyState
  );
  assert.equal(agyCol.reasonings.at(-1)?.text, "First\n\nSecond");

  const hermes = new HermesRunner(host);
  const hermesState = {
    accumulatedText: "",
    accumulatedReasoning: "",
    hadToolSinceReasoning: false,
    activeToolSteps: new Map(),
  };
  const hCol = createCollector();
  hermes.handleLine(JSON.stringify({ type: "reasoning", text: "Part A" }), hCol.cb, hermesState);
  hermes.handleLine(JSON.stringify({ type: "tool_use", call_id: "c1", name: "read", input: { path: "a.md" } }), hCol.cb, hermesState);
  hermes.handleLine(JSON.stringify({ type: "reasoning", text: "Part B" }), hCol.cb, hermesState);
  assert.equal(hCol.reasonings.at(-1)?.text, "Part A\n\nPart B");
});

test("AntigravityRunner does not claim Hermes/Pi IDs and stats skip undated messages in 5h/week", async () => {
  const histories: HistoryMap = {
    "hermes-sess-001": [
      { role: "assistant", text: "h", tokens: { input: 500, output: 50 }, timestamp: Date.now() },
    ],
    "pi-sess-001": [
      { role: "assistant", text: "p", tokens: { input: 600, output: 60 }, timestamp: Date.now() },
    ],
    "0da89d6e-47ea-4d39-aa41-2bd0aa103371": [
      { role: "assistant", text: "undated", tokens: { input: 100, output: 10 } },
      { role: "assistant", text: "recent", tokens: { input: 25, output: 5 }, timestamp: Date.now() },
    ],
  };
  const host = createMockHost({ sessionEngines: {} }, histories);
  const agy = new AntigravityRunner(host);
  const agySessions = await agy.listSessions();
  const ids = agySessions.map((s) => s.id);
  assert.equal(ids.includes("hermes-sess-001"), false);
  assert.equal(ids.includes("pi-sess-001"), false);
  assert.equal(ids.includes("0da89d6e-47ea-4d39-aa41-2bd0aa103371"), true);

  const stats = await agy.getUsageStats();
  assert.equal(stats.h5.input, 25);
  assert.equal(stats.week.input, 25);
  assert.equal(stats.month.input, 125);
});

test("PiRunner.buildArgs separates options from prompt with -- and spawnJsonlStream recovers after oversized line", async () => {
  const host = createMockHost();
  const pi = new PiRunner(host);
  const args = pi.buildArgs({ prompt: "- leading dash", fileAttachments: ["a.md"] });
  const sepIdx = args.indexOf("--");
  assert.ok(sepIdx >= 0);
  assert.equal(args[sepIdx + 1], `@${join("/mock/vault", "a.md")}`);
  assert.equal(args[sepIdx + 2], "- leading dash");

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
  const script = [
    `const big = "x".repeat(${MAX_STREAM_LINE_BYTES + 100});`,
    "process.stdout.write(big + '\\n' + JSON.stringify({ text: 'ok' }) + '\\n');",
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

  assert.equal(col.errors.length, 1);
  assert.match(col.errors[0], /exceeded maximum buffer size/);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).text, "ok");
});

test("PiRunner deduplicates message_end/agent_end usage and joins multi-block content", () => {
  const host = createMockHost();
  const pi = new PiRunner(host);
  const col = createCollector();
  const state = {
    accumulatedText: "",
    accumulatedReasoning: "",
    toolTitles: new Map(),
    emittedUsage: false,
  };

  const assistantMsg = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Plan A" },
      { type: "thinking", thinking: "Plan B" },
      { type: "text", text: "First paragraph." },
      { type: "text", text: "Second paragraph." },
    ],
    usage: { input: 100, output: 40, totalTokens: 140, cost: { total: 0.002 } },
  };

  pi.handleLine(JSON.stringify({ type: "message_end", message: assistantMsg }), col.cb, state);
  pi.handleLine(JSON.stringify({ type: "agent_end", messages: [assistantMsg] }), col.cb, state);

  assert.equal(col.finishes.length, 1, "agent_end must not double-count message_end usage");
  assert.equal(col.finishes[0].tokens?.total, 140);
  assert.equal(col.finishes[0].cost, 0.002);
  assert.equal(col.texts.at(-1)?.text, "First paragraph.\n\nSecond paragraph.");
  assert.equal(col.reasonings.at(-1)?.text, "Plan A\n\nPlan B");

  // When only agent_end is emitted, usage must still be recorded once
  const col2 = createCollector();
  const state2 = {
    accumulatedText: "",
    accumulatedReasoning: "",
    toolTitles: new Map(),
    emittedUsage: false,
  };
  pi.handleLine(JSON.stringify({ type: "agent_end", messages: [assistantMsg] }), col2.cb, state2);
  assert.equal(col2.finishes.length, 1);
});

test("inlinePromptAttachments preserves attachment order and Antigravity/Hermes caches behave cleanly", async () => {
  const root = await mkdtemp(join(tmpdir(), "vault-agents-order-"));
  try {
    const f1 = join(root, "alpha.md");
    const f2 = join(root, "beta.md");
    const f3 = join(root, "gamma.md");
    await writeFile(f1, "ALPHA_CONTENT", "utf8");
    await writeFile(f2, "BETA_CONTENT", "utf8");
    await writeFile(f3, "GAMMA_CONTENT", "utf8");

    const host = createMockHost();
    const hermes = new HermesRunner(host) as unknown as {
      inlinePromptAttachments: (
        prompt: string,
        files: string[],
        cwd?: string
      ) => string;
    };
    const combined = hermes.inlinePromptAttachments(
      "MAIN_PROMPT",
      [f1, f2, f3],
      root
    );
    const i1 = combined.indexOf("ALPHA_CONTENT");
    const i2 = combined.indexOf("BETA_CONTENT");
    const i3 = combined.indexOf("GAMMA_CONTENT");
    const ip = combined.indexOf("MAIN_PROMPT");
    assert.ok(i1 >= 0 && i2 > i1 && i3 > i2 && ip > i3, "attachments must keep [1, 2, 3] order before prompt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // AntigravityRunner ignores foreign session IDs and does not cache fallback models on failure
  const agyHost = createMockHost();
  const agy = new AntigravityRunner(agyHost);
  for (const foreignId of ["ses_abc123", "hermes-123", "pi-456"]) {
    const args = agy.buildArgs({ prompt: "hi", fileAttachments: [], sessionId: foreignId });
    assert.equal(args.includes("--resume"), false, `Antigravity should ignore ${foreignId}`);
  }

  let agyShouldFail = true;
  (agy as unknown as { execCli: () => Promise<string> }).execCli = async () => {
    if (agyShouldFail) throw new Error("CLI offline");
    return "gemini-live-test  Gemini Live\n";
  };
  const fallbackModels = await agy.listModels(false);
  assert.ok(fallbackModels.length > 0);
  agyShouldFail = false;
  const liveModels = await agy.listModels(false);
  assert.equal(liveModels.includes("gemini-live-test"), true, "fallback models must not stick in cache");

  // HermesRunner cache key respects options.provider
  const hermesHost = createMockHost();
  const hermes2 = new HermesRunner(hermesHost);
  let hermesCalls = 0;
  (
    hermes2 as unknown as {
      execHermesPython: (_script: string, extraArgs?: string[]) => Promise<string | null>;
    }
  ).execHermesPython = async (_script, extraArgs = []) => {
    hermesCalls++;
    const prov = extraArgs[0] || "default";
    return JSON.stringify({ models: [`${prov}/model-${hermesCalls}`] });
  };

  hermesHost.getEngineConfig("hermes").options = { provider: "openai" };
  const m1 = await hermes2.listModels(false);
  const m1Cached = await hermes2.listModels(false);
  assert.equal(hermesCalls, 1);
  assert.deepEqual(m1, m1Cached);
  assert.equal(m1.includes("openai/model-1"), true);

  hermesHost.getEngineConfig("hermes").options = { provider: "anthropic" };
  const m2 = await hermes2.listModels(false);
  assert.equal(hermesCalls, 2);
  assert.equal(m2.includes("anthropic/model-2"), true);
  assert.equal(m2.includes("openai/model-1"), false);
});

test("Antigravity orchestrator models omit --effort, spinner output parses cleanly, and result.error surfaces", () => {
  for (const orch of [
    "gemini-pro-orchestrator",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator-argon",
  ]) {
    assert.equal(isAntigravityEffortLockedModel(orch), true);
    const host = createMockHost({
      engines: {
        antigravity: { binary: "agy", model: orch, options: { effort: "high" } },
      },
    });
    const agy = new AntigravityRunner(host);
    const args = agy.buildArgs({ prompt: "hello", fileAttachments: [] });
    assert.equal(args.includes("--effort"), false, `${orch} must not receive --effort`);
    assert.equal(args[args.indexOf("--model") + 1], orch);
  }

  assert.equal(isAntigravityEffortLockedModel("custom-model"), false);
  assert.equal(isAntigravityEffortLockedModel("gemini-4-neon-xhigh"), true);

  // Spinner frames with \r and ANSI codes must not drop the first model
  const rawModelsOut =
    "\r\x1b[2K⠋ Fetching available models...\r⠙ Fetching available models...\r" +
    "gemini-4-neon-high             Gemini 4 Neon (High)\n" +
    "gemini-pro-orchestrator-neon   Orchestrator (Neon)\n";
  const parsed = parseAntigravityModelsOutput(rawModelsOut);
  assert.deepEqual(parsed, [
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  ]);

  // result.status === ERROR must invoke onError instead of silently succeeding
  const col = createCollector();
  const agy = new AntigravityRunner(createMockHost());
  agy.handleLine(
    JSON.stringify({
      event: "result",
      result: {
        status: "ERROR",
        error: "invalid model selection: --effort is not supported",
      },
    }),
    col.cb
  );
  assert.equal(col.errors.length, 1);
  assert.match(col.errors[0], /--effort is not supported/);
  assert.equal(col.finishes.length, 0);
});

test("AntigravityRunner ACP client handles interactive permissions, orchestrator set_model, and live context usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "vault-agents-acp-"));
  try {
    const mockAcp = join(root, "mock-agy-acp.mjs");
    await writeFile(
      mockAcp,
      [
        "#!/usr/bin/env node",
        "const args = process.argv.slice(2);",
        "if (args[0] !== 'acp') process.exit(2);",
        "let buf = '';",
        "let sessionId = 'acp-sess-123';",
        "let promptReqId = null;",
        "let selectedModel = '';",
        "function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('end', () => process.exit(0));",
        "process.stdin.on('data', (chunk) => {",
        "  buf += chunk;",
        "  let idx;",
        "  while ((idx = buf.indexOf('\\n')) >= 0) {",
        "    const line = buf.slice(0, idx).trim();",
        "    buf = buf.slice(idx + 1);",
        "    if (!line) continue;",
        "    const msg = JSON.parse(line);",
        "    if (msg.method === 'initialize') {",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });",
        "    } else if (msg.method === 'session/new' || msg.method === 'session/resume') {",
        "      sessionId = msg.params?.sessionId || 'acp-sess-new-1';",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId, models: { currentModelId: 'gemini-4-neon-high', availableModels: [{ modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }] } } });",
        "    } else if (msg.method === 'session/set_model') {",
        "      selectedModel = msg.params.modelId;",
        "      send({ jsonrpc: '2.0', id: msg.id, result: {} });",
        "    } else if (msg.method === 'session/prompt') {",
        "      promptReqId = msg.id;",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used: 4200, size: 1048576 } } });",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking permission...' } } } });",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', name: 'run_command', args: { CommandLine: 'git push --dry-run' }, status: 'pending', title: 'git push --dry-run' } } });",
        "      send({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'tc1', name: 'run_command', rawInput: { CommandLine: 'git push --dry-run' }, title: 'git push --dry-run' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });",
        "    } else if (msg.id === 'perm-1' && msg.result) {",
        "      const chosen = msg.result.outcome?.optionId || 'cancelled';",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', name: 'run_command', status: chosen === 'allow' ? 'completed' : 'failed', rawOutput: 'decision=' + chosen } } });",
        "      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MODEL=' + selectedModel + ' DECISION=' + chosen } } } });",
        "      send({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 25, thoughtTokens: 15, totalTokens: 140 } } });",
        "      setTimeout(() => process.exit(0), 20);",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      "utf8"
    );
    await chmod(mockAcp, 0o755);

    // 1. Interactive permission prompt when autoApprove = false
    const hostInteractive = createMockHost({
      autoApprove: false,
      engines: {
        antigravity: {
          binary: mockAcp,
          model: "gemini-pro-orchestrator-neon",
          options: { effort: "high" },
        },
      },
    });
    const agyInteractive = new AntigravityRunner(hostInteractive);
    let agyAuto: AntigravityRunner | null = null;
    try {
    const col1 = createCollector();
    const permReqs: Array<{ command?: string; optionIds: string[] }> = [];
    const ctxUpdates: Array<{ used: number; limit: number }> = [];

    await new Promise<void>((resolve) => {
      agyInteractive.runStream(
        { prompt: "test perm", fileAttachments: [], cwd: process.cwd() },
        {
          ...col1.cb,
          onPermissionRequest: (req) => {
            permReqs.push({
              command: req.command,
              optionIds: req.options.map((o) => o.optionId),
            });
            req.respond("allow");
          },
          onContextUsage: (used, limit) => ctxUpdates.push({ used, limit }),
          onDone: (code) => {
            col1.dones.push(code);
            resolve();
          },
        }
      );
    });

    assert.equal(col1.dones[0], 0);
    assert.equal(permReqs.length, 1);
    assert.equal(permReqs[0].command, "git push --dry-run");
    assert.deepEqual(permReqs[0].optionIds, ["allow", "deny"]);
    assert.deepEqual(ctxUpdates, [{ used: 4200, limit: 1048576 }]);
    assert.equal(
      col1.texts.at(-1)?.text,
      "MODEL=gemini-pro-orchestrator-neon DECISION=allow"
    );
    assert.equal(col1.reasonings.at(-1)?.text, "Checking permission...");
    assert.equal(col1.finishes.at(-1)?.tokens?.total, 140);

    // 2. autoApprove = true auto-allows without prompting UI, and resumes existing session
    const hostAuto = createMockHost({
      autoApprove: true,
      engines: {
        antigravity: {
          binary: mockAcp,
          model: "gemini-pro-orchestrator-neon",
          options: { effort: "high" },
        },
      },
    });
    agyAuto = new AntigravityRunner(hostAuto);
    const col2 = createCollector();
    let uiPrompted = false;

    await new Promise<void>((resolve) => {
      agyAuto!.runStream(
        {
          prompt: "test auto",
          fileAttachments: [],
          sessionId: "existing-uuid-999",
          cwd: process.cwd(),
        },
        {
          ...col2.cb,
          onPermissionRequest: () => {
            uiPrompted = true;
          },
          onDone: (code) => {
            col2.dones.push(code);
            resolve();
          },
        }
      );
    });

    assert.equal(col2.dones[0], 0);
    assert.equal(uiPrompted, false, "autoApprove should not prompt UI");
    assert.equal(col2.sessions[0], "existing-uuid-999");
    assert.equal(
      col2.texts.at(-1)?.text,
      "MODEL=gemini-pro-orchestrator-neon DECISION=allow"
    );
    } finally {
      agyInteractive.killAll();
      agyAuto?.killAll();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("CodexRunner parses sample-stream.ndjson, builds safe exec/resume args, and parses models cache", () => {
  const host = createMockHost({
    autoApprove: false,
    engines: {
      codex: {
        binary: "codex",
        model: "gpt-6.3-astra",
        options: { reasoningEffort: "ultra", sandbox: "read-only", profile: "work" },
      },
    },
  });
  const codex = new CodexRunner(host);

  // 1. New session args
  const newArgs = codex.buildArgs(
    { prompt: "-leading-dash prompt", fileAttachments: ["pic.png"], sessionId: "" },
    "/mock/vault"
  );
  assert.equal(newArgs[0], "exec");
  assert.equal(newArgs.includes("--json"), true);
  assert.equal(newArgs.includes("--skip-git-repo-check"), true);
  assert.equal(newArgs[newArgs.indexOf("--model") + 1], "gpt-6.3-astra");
  assert.equal(newArgs[newArgs.indexOf("-c") + 1], "model_reasoning_effort=ultra");
  assert.equal(newArgs[newArgs.indexOf("-s") + 1], "read-only");
  assert.equal(newArgs[newArgs.indexOf("--profile") + 1], "work");
  assert.equal(newArgs.includes("-i"), true);
  assert.equal(newArgs.includes("--dangerously-bypass-approvals-and-sandbox"), false);
  const sepIdx = newArgs.indexOf("--");
  assert.ok(sepIdx > 0);
  assert.equal(newArgs[sepIdx + 1], "-leading-dash prompt");

  // 2. Resume args omit -s and --profile (unsupported by `codex exec resume`)
  const resumeArgs = codex.buildArgs({
    prompt: "Follow up",
    fileAttachments: [],
    sessionId: "01a27495-8407-7b90-a468-2bbfd4ea8852",
  });
  assert.equal(resumeArgs[0], "exec");
  assert.equal(resumeArgs[1], "resume");
  assert.equal(resumeArgs.includes("-s"), false);
  assert.equal(resumeArgs.includes("--profile"), false);
  const rSep = resumeArgs.indexOf("--");
  assert.equal(resumeArgs[rSep + 1], "01a27495-8407-7b90-a468-2bbfd4ea8852");
  assert.equal(resumeArgs[rSep + 2], "Follow up");

  // 3. Parse NDJSON fixture
  const fixturePath = join(process.cwd(), "test", "fixtures", "codex", "sample-stream.ndjson");
  const lines = readFileSync(fixturePath, "utf8").split(/\r?\n/).filter(Boolean);
  const col = createCollector();
  const state = { textParts: new Map<string, string>(), reasoningParts: new Map<string, string>() };
  for (const line of lines) codex.handleLine(line, col.cb, state);

  assert.equal(col.sessions[0], "01a27495-8407-7b90-a468-2bbfd4ea8852");
  assert.equal(col.reasonings.at(-1)?.text, "Checking workspace files first.");
  assert.equal(col.steps.length, 3);
  assert.equal(col.steps[0].tool, "run_command");
  assert.equal(col.steps[0].state, "running");
  assert.equal(col.steps[1].state, "completed");
  assert.equal(col.steps[2].tool, "edit_file");
  assert.equal(col.steps[2].title, "Notes.md");
  assert.equal(col.texts.at(-1)?.text, "All set, updated Notes.md.");
  assert.equal(col.finishes[0]?.tokens?.input, 11870);
  assert.equal(col.finishes[0]?.tokens?.output, 18);
  assert.equal(col.finishes[0]?.tokens?.reasoning, 7);
  assert.equal(col.finishes[0]?.tokens?.total, 11888);

  // 4. Parse models_cache.json and app-server model/list
  const parsedCache = parseCodexModelsCache(
    JSON.stringify({
      models: [
        {
          slug: "gpt-6.3-astra",
          display_name: "GPT-6.3-Astra",
          visibility: "list",
          context_window: 272000,
          supported_reasoning_levels: [
            { effort: "persistent" },
            { effort: "low" },
            { effort: "ultra" },
            { effort: "high" },
          ],
        },
        {
          slug: "gpt-reserve",
          display_name: "GPT-Reserve",
          visibility: "hide",
          context_window: 272000,
        },
      ],
    })
  );
  assert.equal(parsedCache.entries.length, 1, "hidden models must be excluded");
  assert.equal(parsedCache.entries[0].id, "gpt-6.3-astra");
  assert.equal(parsedCache.entries[0].contextLimit, 272000);
  assert.deepEqual(parsedCache.entries[0].efforts, ["low", "high", "ultra", "persistent"]);
  assert.equal(parsedCache.contextBySlug.get("gpt-reserve"), 272000);

  const parsedLive = parseCodexAppServerModels(
    [
      {
        model: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "low" }],
      },
      { model: "hidden-one", displayName: "Hidden", hidden: true },
    ],
    new Map([["gpt-6.2-sol", 500000]])
  );
  assert.equal(parsedLive.length, 1);
  assert.equal(parsedLive[0].contextLimit, 500000);
  assert.deepEqual(parsedLive[0].efforts, ["low", "high"]);
});

test("CodexRunner app-server client handles streaming deltas, interactive approvals, resume, and exec fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "vault-agents-codex-"));
  try {
    const mockCodex = join(root, "mock-codex.mjs");
    await writeFile(
      mockCodex,
      [
        "#!/usr/bin/env node",
        "const args = process.argv.slice(2);",
        "if (args[0] !== 'app-server') process.exit(2);",
        "let buf = '';",
        "let threadId = '01a27495-0000-7000-8000-000000000001';",
        "let lastModel = '';",
        "let lastEffort = '';",
        "let decisions = [];",
        "function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('end', () => process.exit(0));",
        "process.stdin.on('data', (chunk) => {",
        "  buf += chunk;",
        "  let nl;",
        "  while ((nl = buf.indexOf('\\n')) >= 0) {",
        "    const line = buf.slice(0, nl).trim();",
        "    buf = buf.slice(nl + 1);",
        "    if (!line) continue;",
        "    const msg = JSON.parse(line);",
        "    if (msg.method === 'initialize') {",
        "      send({ id: msg.id, result: { userAgent: 'codex-mock/0.177.4' } });",
        "    } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {",
        "      threadId = msg.params?.threadId || threadId;",
        "      lastModel = msg.params?.model || '';",
        "      send({ id: msg.id, result: { thread: { id: threadId } } });",
        "    } else if (msg.method === 'turn/start') {",
        "      lastEffort = msg.params?.effort || '';",
        "      send({ id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } });",
        "      send({ method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r1', delta: 'Inspecting vault...' } });",
        "      send({ method: 'item/started', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'git status', cwd: '/mock/vault', status: 'inProgress' } } });",
        "      send({ id: 'apr-cmd', method: 'item/commandExecution/requestApproval', params: { threadId, turnId: 'turn-1', itemId: 'cmd-1', command: 'git status', cwd: '/mock/vault', reason: 'Inspect git state' } });",
        "    } else if (msg.id === 'apr-cmd' && msg.result) {",
        "      decisions.push(msg.result.decision);",
        "      send({ method: 'item/completed', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'git status', status: 'completed', aggregatedOutput: 'clean' } } });",
        "      send({ id: 'apr-file', method: 'item/fileChange/requestApproval', params: { threadId, turnId: 'turn-1', itemId: 'fc-1', grantRoot: '/mock/vault', reason: 'Edit Notes.md' } });",
        "    } else if (msg.id === 'apr-file' && msg.result) {",
        "      decisions.push(msg.result.decision);",
        "      send({ method: 'item/completed', params: { item: { id: 'fc-1', type: 'fileChange', changes: [{ path: '/mock/vault/Notes.md', kind: 'update' }], status: 'completed' } } });",
        "      send({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'MODEL=' + lastModel } });",
        "      send({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: ' EFFORT=' + lastEffort + ' DEC=' + decisions.join(',') } });",
        "      send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'turn-1', tokenUsage: { modelContextWindow: 272000, last: { totalTokens: 5050, inputTokens: 5000, cachedInputTokens: 3000, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 12 } } } });",
        "      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn-1', status: 'completed', items: [] } } });",
        "      setTimeout(() => process.exit(0), 20);",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      "utf8"
    );
    await chmod(mockCodex, 0o755);

    const hostInteractive = createMockHost({
      autoApprove: false,
      engines: {
        codex: {
          binary: mockCodex,
          model: "gpt-6.3-astra",
          options: { reasoningEffort: "high", sandbox: "workspace-write", profile: "" },
        },
      },
    });
    const codexInteractive = new CodexRunner(hostInteractive);
    let codexAuto: CodexRunner | null = null;
    let codexFallback: CodexRunner | null = null;

    try {
      // 1. Interactive command + fileChange approval cards
      const col1 = createCollector();
      const permReqs: Array<{ toolName: string; command?: string; filePath?: string }> = [];
      const ctxUpdates: Array<{ used: number; limit: number }> = [];

      await new Promise<void>((resolve) => {
        codexInteractive.runStream(
          { prompt: "update notes", fileAttachments: [], cwd: process.cwd() },
          {
            ...col1.cb,
            onPermissionRequest: (req) => {
              permReqs.push({
                toolName: req.toolName,
                command: req.command,
                filePath: req.filePath,
              });
              req.respond(req.toolName === "edit_file" ? "acceptForSession" : "accept");
            },
            onContextUsage: (used, limit) => ctxUpdates.push({ used, limit }),
            onDone: (code) => {
              col1.dones.push(code);
              resolve();
            },
          }
        );
      });

      assert.equal(col1.dones[0], 0);
      assert.equal(col1.sessions[0], "01a27495-0000-7000-8000-000000000001");
      assert.equal(permReqs.length, 2);
      assert.equal(permReqs[0].command, "git status");
      assert.equal(permReqs[1].toolName, "edit_file");
      assert.equal(permReqs[1].filePath, "/mock/vault");
      assert.deepEqual(ctxUpdates, [{ used: 5000, limit: 272000 }]);
      assert.equal(col1.reasonings.at(-1)?.text, "Inspecting vault...");
      assert.equal(
        col1.texts.at(-1)?.text,
        "MODEL=gpt-6.3-astra EFFORT=high DEC=accept,acceptForSession"
      );
      assert.equal(col1.finishes.at(-1)?.tokens?.input, 5000);
      assert.equal(col1.finishes.at(-1)?.tokens?.total, 5050);

      // 2. autoApprove = true skips UI permission cards and resumes thread
      const hostAuto = createMockHost({
        autoApprove: true,
        engines: {
          codex: {
            binary: mockCodex,
            model: "gpt-6.2-sol",
            options: { reasoningEffort: "ultra", sandbox: "", profile: "" },
          },
        },
      });
      codexAuto = new CodexRunner(hostAuto);
      const col2 = createCollector();
      let prompted = false;

      await new Promise<void>((resolve) => {
        codexAuto!.runStream(
          {
            prompt: "continue",
            fileAttachments: [],
            sessionId: "01a27495-9999-7000-8000-000000000002",
            cwd: process.cwd(),
          },
          {
            ...col2.cb,
            onPermissionRequest: () => {
              prompted = true;
            },
            onDone: (code) => {
              col2.dones.push(code);
              resolve();
            },
          }
        );
      });

      assert.equal(col2.dones[0], 0);
      assert.equal(prompted, false);
      assert.equal(col2.sessions[0], "01a27495-9999-7000-8000-000000000002");
      assert.equal(
        col2.texts.at(-1)?.text,
        "MODEL=gpt-6.2-sol EFFORT=ultra DEC=accept,accept"
      );

      // 3. Transparent fallback to `codex exec --json` via test/mock-cli.mjs
      const mockCliPath = join(process.cwd(), "test", "mock-cli.mjs");
      const hostFallback = createMockHost({
        autoApprove: false,
        engines: {
          codex: {
            binary: mockCliPath,
            model: "gpt-6.3-astra",
            options: { reasoningEffort: "low", sandbox: "", profile: "" },
          },
        },
      });
      codexFallback = new CodexRunner(hostFallback);
      const col3 = createCollector();
      await new Promise<void>((resolve) => {
        codexFallback!.runStream(
          { prompt: "hello fallback", fileAttachments: [], cwd: process.cwd() },
          {
            ...col3.cb,
            onDone: (code) => {
              col3.dones.push(code);
              resolve();
            },
          }
        );
      });

      assert.equal(col3.dones[0], 0);
      assert.equal(col3.sessions[0], "01a27495-8407-7b90-a468-2bbfd4ea8852");
      assert.equal(col3.texts.at(-1)?.text, "All set, updated Notes.md.");
    } finally {
      codexInteractive.killAll();
      codexAuto?.killAll();
      codexFallback?.killAll();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
