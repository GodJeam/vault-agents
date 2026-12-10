import { existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import type {
  AgentProvider,
  ProviderDescriptor,
  RunnerHost,
} from "../../core/provider";
import type {
  EngineType,
  ModelCatalogEntry,
  RunHandle,
  RunRequest,
  SessionInfo,
  StreamCallbacks,
  UsageStats,
} from "../../core/types";
import { groupAntigravityCatalog } from "../../core/modelCatalog";
import { substitute } from "../../i18n";
import { redact } from "../../core/redact";
import { BaseCliRunner, MAX_STREAM_LINE_BYTES } from "../base";
import { AGENT_ICON_IDS } from "../../shared/agentIcons";
import type { AntigravityEvent } from "./types";
import { runAntigravityAcpTurn, type AcpDiscoveredModel } from "./acp";

// Legacy Antigravity conversation ids are UUIDs, while OpenCode uses "ses_...",
// Hermes uses "hermes-...", and Pi uses "pi-..." or its own IDs. Used to
// attribute untagged history entries that pre-date `sessionEngines`.
const ANTIGRAVITY_ID_HINT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * Return true when an Antigravity model ID either encodes its effort in its
 * name (e.g. `gemini-4-neon-high`) or is an orchestrator/fixed model that
 * rejects the `--effort` CLI flag.
 */
export function isAntigravityEffortLockedModel(model: string): boolean {
  const m = (model || "").trim();
  if (!m) return false;
  return /-(low|medium|high|xhigh|max)$/i.test(m) || /orchestrator/i.test(m);
}

/** Parse `agy models` CLI stdout (handling `\r` spinner frames and ANSI codes). */
export function parseAntigravityModelsOutput(
  out: string
): Array<{ id: string; label?: string }> {
  const entries: Array<{ id: string; label?: string }> = [];
  const seen = new Set<string>();
  const clean = out.replace(ANSI_ESCAPE_RE, "");
  for (const rawLine of clean.split(/[\r\n]+/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-zA-Z0-9_.-]+)(?:\s+(.+))?$/);
    if (!match) continue;
    const id = match[1];
    const rest = match[2]?.trim();
    if (
      id === "Fetching" ||
      id === "Usage" ||
      id === "Available" ||
      seen.has(id)
    ) {
      continue;
    }
    // Skip spinner/status lines like "Fetching available models..."
    if (rest && /^available models/i.test(rest)) continue;
    seen.add(id);
    entries.push({ id, label: rest || undefined });
  }
  return entries;
}

export const ANTIGRAVITY_DESCRIPTOR: ProviderDescriptor = {
  id: "antigravity",
  displayName: "Antigravity CLI (Google AI Pro)",
  shortName: "Antigravity",
  icon: AGENT_ICON_IDS.antigravity,
  defaultBinary: "agy",
  defaultModel: "gemini-4-neon-high",
  binaryDesc:
    "Command or full path to the agy executable. Default is 'agy' or " +
    "'~/.local/bin/agy'.",
  modelDesc:
    "Pick a model from Antigravity (Gemini 3.8 Flash, Claude Opus/Sonnet " +
    "5.5). The effort is part of the model name. Included with Google " +
    "AI Pro.",
  included: true,
  costNote: "Google AI Pro",
  supportsSessions: "local-db",
  supportsUsageStats: true,
  supportsDbCleanup: false,
  effortConfig: {
    mode: "model-suffix",
    optionKey: "effort",
    defaultEffort: "high",
    defaultEfforts: ["low", "medium", "high", "xhigh", "max"],
    lockedModelPattern: /orchestrator/i,
  },
  options: [
    {
      key: "effort",
      label: "Reasoning effort",
      desc:
        "Effort sent only for models whose name does not already include it. " +
        "Antigravity model names usually end with -low/-medium/-high.",
      type: "select",
      default: "high",
      choices: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra high" },
        { value: "max", label: "Max" },
      ],
    },
  ],
};

const FALLBACK_ANTIGRAVITY_MODELS: Array<{ id: string; label: string }> = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
  { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
  { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
];

export class AntigravityRunner extends BaseCliRunner implements AgentProvider {
  readonly descriptor = ANTIGRAVITY_DESCRIPTOR;
  readonly id: EngineType = "antigravity";
  readonly displayName = "Antigravity CLI";
  readonly engine: EngineType = "antigravity";
  readonly included = true;
  readonly costNote = "Google AI Pro";

  private cachedModels: string[] | null = null;
  private cachedCatalog: ModelCatalogEntry[] | null = null;
  private cachedModelsBin = "";
  private inflightModels: Promise<string[]> | null = null;
  private inflightModelsBin = "";
  protected modelLabels = new Map<string, string>();
  private acpUnsupportedBins = new Set<string>();

  constructor(plugin: RunnerHost) {
    super(plugin);
  }

  private getConfig() {
    return this.plugin.getEngineConfig("antigravity");
  }

  override invalidateBinaryCache(): void {
    super.invalidateBinaryCache();
    this.acpUnsupportedBins.clear();
    this.cachedModels = null;
    this.cachedCatalog = null;
    this.cachedModelsBin = "";
  }

  getModelCacheKey(): string {
    return this.resolveBinaryPath(this.getConfig().binary || "agy");
  }

  private buildCatalogFromRaw(
    rawEntries: Array<{ id: string; label?: string }>
  ): ModelCatalogEntry[] {
    return groupAntigravityCatalog(
      rawEntries.map((e) => ({
        id: e.id,
        label: e.label || this.modelLabels.get(e.id),
        contextLimit: this.estimateModelContextLimit(e.id, 128_000),
      }))
    );
  }

  getCachedModelCatalog(): ModelCatalogEntry[] {
    const bin = this.getModelCacheKey();
    if (this.cachedCatalog && this.cachedModelsBin === bin) {
      return this.cachedCatalog;
    }
    return [];
  }

  getFallbackModelCatalog(): ModelCatalogEntry[] {
    return this.buildCatalogFromRaw(FALLBACK_ANTIGRAVITY_MODELS);
  }

  async getVersion(): Promise<string> {
    const bin = this.resolveBinaryPath(this.getConfig().binary || "agy");
    return this.fetchCliVersion(bin, "agy");
  }

  async listModels(forceRefresh = false): Promise<string[]> {
    const bin = this.resolveBinaryPath(this.getConfig().binary || "agy");
    if (
      !forceRefresh &&
      this.cachedModels &&
      this.cachedModels.length > 0 &&
      this.cachedModelsBin === bin
    ) {
      return this.cachedModels;
    }
    if (this.inflightModels && this.inflightModelsBin === bin) {
      return this.inflightModels;
    }
    const promise = this.fetchModelsInternal(bin).finally(() => {
      if (this.inflightModels === promise) {
        this.inflightModels = null;
      }
    });
    this.inflightModels = promise;
    this.inflightModelsBin = bin;
    return promise;
  }

  async listModelCatalog(forceRefresh = false): Promise<ModelCatalogEntry[]> {
    await this.listModels(forceRefresh);
    const live = this.getCachedModelCatalog();
    return live.length > 0 ? live : this.getFallbackModelCatalog();
  }

  private async fetchModelsInternal(bin: string): Promise<string[]> {
    try {
      const out = await this.execCli(bin, ["models"]);
      const parsed = parseAntigravityModelsOutput(out);
      const models = parsed.map((e) => e.id);
      if (models.length > 0) {
        for (const e of parsed) {
          if (e.label) this.modelLabels.set(e.id, e.label);
        }
        this.cachedModels = models;
        this.cachedCatalog = this.buildCatalogFromRaw(parsed);
        this.cachedModelsBin = bin;
        return models;
      }
    } catch (e) {
      console.warn(
        "[vault-agents] Failed to fetch agy models dynamically:",
        redact(e)
      );
    }

    // Default fallback models for Antigravity (Google AI Pro). Intentionally
    // not cached so a subsequent open retries dynamic discovery if CLI recovers.
    return FALLBACK_ANTIGRAVITY_MODELS.map((m) => m.id);
  }

  async listSessions(): Promise<SessionInfo[]> {
    const sessions: SessionInfo[] = [];
    const seenIds = new Set<string>();

    // 1. Try querying conversation_summaries.db via sqlite3 -json
    const dbPath = this.getDbPath();
    if (existsSync(dbPath)) {
      try {
        const query =
          "SELECT conversation_id AS id, title, " +
          "CAST(strftime('%s', last_modified_time) AS INTEGER) AS sec " +
          "FROM conversation_summaries " +
          "ORDER BY last_modified_time DESC LIMIT 50";
        const out = await this.execSqliteJson(dbPath, query);
        const rows = JSON.parse(out.trim() || "[]") as Array<{
          id?: string;
          title?: string;
          sec?: number;
        }>;
        for (const row of rows) {
          const id = row.id?.trim();
          if (!id) continue;
          const title = row.title?.trim() || id;
          const sec = Number(row.sec);
          const updated =
            Number.isFinite(sec) && sec > 0 ? sec * 1000 : Date.now();
          sessions.push({
            id,
            title,
            updated,
            engine: "antigravity",
          });
          seenIds.add(id);
        }
      } catch {
        // Fallback if sqlite3 is missing or older than 3.33 (no -json flag)
        try {
          const query =
            "SELECT conversation_id, " +
            "replace(replace(title, char(10), ' '), '|', ' '), " +
            "strftime('%s', last_modified_time) " +
            "FROM conversation_summaries " +
            "ORDER BY last_modified_time DESC LIMIT 50";
          const out = await this.execSqlite(dbPath, query);
          for (const line of out.trim().split("\n")) {
            const parts = line.split("|");
            const id = parts[0]?.trim();
            if (!id) continue;
            const title = parts[1]?.trim() || id;
            const sec = parseInt(parts[2]?.trim() || "", 10);
            const updated = !isNaN(sec) && sec > 0 ? sec * 1000 : Date.now();
            sessions.push({
              id,
              title,
              updated,
              engine: "antigravity",
            });
            seenIds.add(id);
          }
        } catch {
          // Fall through to history
        }
      }
    }

    // 2. Add any Antigravity sessions saved in Obsidian histories
    sessions.push(
      ...this.listHistorySessions("antigravity", seenIds, ANTIGRAVITY_ID_HINT)
    );

    return sessions;
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    const dbPath = this.getDbPath();
    if (existsSync(dbPath)) {
      try {
        const safeTitle = this.sqlEscape(title);
        const safeId = this.sqlEscape(sessionId);
        const query = [
          "UPDATE conversation_summaries",
          `SET title = '${safeTitle}'`,
          `WHERE conversation_id = '${safeId}'`,
        ].join(" ");
        await this.execSqlite(dbPath, query);
      } catch (e) {
        console.debug(
          "[vault-agents] Antigravity renameSession failed:",
          redact(e)
        );
      }
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    const dbPath = this.getDbPath();
    if (existsSync(dbPath)) {
      try {
        const safeId = this.sqlEscape(sessionId);
        const query = [
          "DELETE FROM conversation_summaries",
          `WHERE conversation_id = '${safeId}'`,
        ].join(" ");
        await this.execSqlite(dbPath, query);
      } catch (e) {
        console.debug(
          "[vault-agents] Antigravity deleteSession failed:",
          redact(e)
        );
      }
    }
  }

  async getModelContextLimit(model: string): Promise<number> {
    return this.estimateModelContextLimit(model, 128_000);
  }

  async getSessionTokens(
    sessionId: string
  ): Promise<{ input: number; output: number }> {
    return this.getHistorySessionTokens(sessionId);
  }

  async getUsageStats(): Promise<UsageStats> {
    return this.computeHistoryUsageStats("antigravity", ANTIGRAVITY_ID_HINT);
  }

  /**
   * Build CLI arguments for an Antigravity invocation (exposed for testing)
   */
  public buildArgs(req: RunRequest): string[] {
    const s = this.plugin.settings;
    const cfg = this.getConfig();
    const cwd = req.cwd ?? this.getVaultPath() ?? undefined;

    const finalPrompt = this.inlinePromptAttachments(
      req.prompt,
      req.fileAttachments,
      cwd
    );

    const args = ["-p", finalPrompt, "--output-format", "stream-json"];

    if (s.autoApprove) {
      args.push("--dangerously-skip-permissions");
    }

    const sid = req.sessionId !== undefined ? req.sessionId : s.sessionId;
    if (sid && !/^(?:ses_|hermes-|pi-)/i.test(sid)) {
      args.push("--conversation", sid);
    }

    const model = cfg.model || ANTIGRAVITY_DESCRIPTOR.defaultModel;
    if (model) {
      args.push("--model", model);
    }

    // Antigravity effort-suffixed models (e.g. "gemini-4-neon-high") and
    // orchestrator models (e.g. "gemini-pro-orchestrator-neon") reject
    // `--effort`. Only pass `--effort` for generic/custom models without it.
    const effort = cfg.options.effort;
    if (!isAntigravityEffortLockedModel(model || "") && effort) {
      args.push("--effort", effort);
    }

    return args;
  }

  private runPrintStream(
    req: RunRequest,
    cb: StreamCallbacks,
    cwd: string | undefined,
    bin: string
  ): RunHandle {
    const args = this.buildArgs({ ...req, cwd });
    const streamState = {
      accumulatedText: "",
      reasoningParts: new Map<string, string>(),
      emittedQuestionSteps: new Set<string>(),
    };

    return this.spawnJsonlStream(
      bin,
      args,
      cwd,
      (line) => this.handleLine(line, cb, streamState),
      cb
    );
  }

  private absorbDiscoveredAcpModels(
    bin: string,
    models: AcpDiscoveredModel[]
  ): void {
    const rawEntries: Array<{ id: string; label?: string }> = [];
    const seen = new Set<string>();
    for (const m of models) {
      const id = m.modelId?.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = m.name?.trim();
      if (label) this.modelLabels.set(id, label);
      rawEntries.push({ id, label });
    }
    if (rawEntries.length > 0) {
      this.cachedModels = rawEntries.map((e) => e.id);
      this.cachedCatalog = this.buildCatalogFromRaw(rawEntries);
      this.cachedModelsBin = bin;
    }
  }

  runStream(
    reqOrPrompt: RunRequest | string,
    fileAttachmentsOrCb?: string[] | StreamCallbacks,
    maybeCb?: StreamCallbacks
  ): RunHandle {
    const { req, cb } = this.normalizeRunArgs(
      reqOrPrompt,
      fileAttachmentsOrCb,
      maybeCb
    );
    const cwd = req.cwd ?? this.getVaultPath() ?? undefined;
    const cfg = this.getConfig();
    const bin = this.resolveBinaryPath(cfg.binary || "agy");

    if (this.acpUnsupportedBins.has(bin)) {
      return this.runPrintStream(req, cb, cwd, bin);
    }

    const s = this.plugin.settings;
    const rawSid = req.sessionId !== undefined ? req.sessionId : s.sessionId;
    const resumeSessionId =
      rawSid && !/^(?:ses_|hermes-|pi-)/i.test(rawSid) ? rawSid : undefined;
    const model = cfg.model || ANTIGRAVITY_DESCRIPTOR.defaultModel;
    const effort = cfg.options.effort;
    const finalPrompt = this.inlinePromptAttachments(
      req.prompt,
      req.fileAttachments,
      cwd
    );

    const acpArgs = ["acp", "--stdio"];
    if (s.autoApprove) {
      acpArgs.push("--dangerously-skip-permissions");
    }
    const child = this.spawnBinary(bin, acpArgs, cwd, undefined, "pipe");

    return runAntigravityAcpTurn(
      {
        child,
        cwd: cwd || process.cwd(),
        promptText: finalPrompt,
        imageFiles: req.fileAttachments,
        resumeSessionId,
        modelId: model,
        effort,
        modelLocksEffort: isAntigravityEffortLockedModel(model || ""),
        autoApprove: Boolean(s.autoApprove),
        t: (text) => this.plugin.t(text),
        extractToolTitle: (name, inp, title) =>
          this.extractCommonToolTitle(name, inp, title),
        parseQuestions: (inp) => this.parseCommonQuestions(inp),
        killChild: (c, watch) => this.killProc(c, watch),
        spawnErrorMessage: (e) => this.spawnErrorMessage(e),
        onModelsDiscovered: (models) =>
          this.absorbDiscoveredAcpModels(bin, models),
        onUnsupportedAcp: () => {
          this.acpUnsupportedBins.add(bin);
          return this.runPrintStream(req, cb, cwd, bin);
        },
      },
      cb
    );
  }

  public handleLine(
    line: string,
    cb: StreamCallbacks,
    streamState: {
      accumulatedText: string;
      reasoningParts?: Map<string, string>;
      emittedQuestionSteps?: Set<string>;
    } = {
      accumulatedText: "",
    }
  ): void {
    if (line.length > MAX_STREAM_LINE_BYTES) {
      cb.onRaw?.(`[omitted event of ${line.length} bytes]\n`);
      return;
    }
    let ev: AntigravityEvent;
    try {
      ev = JSON.parse(line);
    } catch {
      cb.onRaw?.(line + "\n");
      return;
    }

    // 1. Init event
    if (ev.event === "init") {
      const cid = ev.conversation_id;
      if (typeof cid === "string" && cid) {
        cb.onSession(cid);
      }
      cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
      return;
    }

    // 2. Step update event
    if (ev.event === "step_update" && ev.step_update) {
      const su = ev.step_update;
      const cid = su.conversation_id;
      if (typeof cid === "string" && cid) {
        cb.onSession(cid);
      }

      const stepType = su.step_type;
      const stepIndex = su.step_index;

      if (stepType === "user_input") {
        cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
      }

      // Accumulate incremental text chunks (delta)
      if (typeof su.text_delta === "string" && su.text_delta) {
        streamState.accumulatedText += su.text_delta;
        cb.onActivity?.(this.plugin.t("Writing response..."));
        cb.onText(streamState.accumulatedText, String(stepIndex ?? 0));
      }

      // Reasoning / thought block if present (preserved across steps)
      const thoughtText =
        typeof su.thought === "string" && su.thought
          ? su.thought
          : typeof su.reasoning === "string" && su.reasoning
            ? su.reasoning
            : "";
      if (thoughtText) {
        const key = String(stepIndex ?? 0);
        if (!streamState.reasoningParts) {
          streamState.reasoningParts = new Map<string, string>();
        }
        streamState.reasoningParts.set(key, thoughtText);
        const fullThought = Array.from(streamState.reasoningParts.values()).join(
          "\n\n"
        );
        cb.onActivity?.(this.plugin.t("Thinking..."));
        cb.onReasoning(fullThought, key);
      }

      // Tool execution: extract descriptive title from parameters for the UI
      if (stepType === "tool") {
        const toolName = String(su.tool_name || su.tool_info?.name || "tool");
        const isDone = su.state === "DONE";
        const isError = su.status === "ERROR" || Boolean(su.error);
        const params = su.tool_info?.parameters;
        const durationMs =
          typeof su.duration_seconds === "number" && su.duration_seconds > 0
            ? Math.round(su.duration_seconds * 1000)
            : undefined;

        // Intercept ask_question tool calls for interactive chat answers
        if (toolName === "ask_question" || toolName === "question") {
          const questions = this.parseCommonQuestions(params);
          const qSummary =
            questions[0]?.question || this.plugin.t("Agent question");
          const stepKey = String(stepIndex ?? qSummary);
          if (!streamState.emittedQuestionSteps) {
            streamState.emittedQuestionSteps = new Set<string>();
          }
          if (
            questions.length > 0 &&
            !streamState.emittedQuestionSteps.has(stepKey)
          ) {
            streamState.emittedQuestionSteps.add(stepKey);
            cb.onQuestion?.(questions);
          }
          cb.onActivity?.(this.plugin.t("Waiting for your answer..."));
          const stepId = `step-${stepIndex ?? Date.now()}-${toolName}`;
          cb.onStep({
            id: stepId,
            tool: toolName,
            title: qSummary,
            state: "completed",
            input: params,
            output: su.tool_info?.output,
            durationMs,
          });
          return;
        }

        const title = this.extractCommonToolTitle(toolName, params);
        if (!isDone) {
          cb.onActivity?.(substitute(this.plugin.t("Running: $1"), title));
        } else {
          cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
        }

        const stepId = `step-${stepIndex ?? Date.now()}-${toolName}`;
        cb.onStep({
          id: stepId,
          tool: toolName,
          title,
          state: isDone ? (isError ? "error" : "completed") : "running",
          input: params,
          output: su.tool_info?.output,
          durationMs,
        });
      }

      return;
    }

    // 3. Result event: synchronize full final response and token usage
    if (ev.event === "result" && ev.result) {
      const res = ev.result;
      if (res.status === "ERROR" || res.error) {
        cb.onError(String(res.error || "Antigravity returned an error"));
        return;
      }
      if (typeof res.response === "string" && res.response.trim()) {
        streamState.accumulatedText = res.response;
        cb.onText(streamState.accumulatedText, "final");
      }
      const u = res.usage ?? {};
      const inputTokens = u.input_tokens ?? 0;
      const outputTokens = u.output_tokens ?? 0;
      const reasoningTokens = u.thinking_tokens ?? 0;
      const cacheReadTokens = u.cache_read_tokens ?? 0;
      const totalTokens =
        u.total_tokens && u.total_tokens > 0
          ? u.total_tokens
          : inputTokens + outputTokens + reasoningTokens;
      cb.onFinish({
        tokens: {
          total: totalTokens,
          input: inputTokens,
          output: outputTokens,
          reasoning: reasoningTokens,
          ...(cacheReadTokens > 0
            ? { cache: { read: cacheReadTokens, write: 0 } }
            : {}),
        },
        cost: 0, // Included with Google AI Pro!
      });
      return;
    }

    // 4. Error event
    if (ev.event === "error" || ev.error) {
      const msg = ev.error?.message || JSON.stringify(ev.error || ev);
      cb.onError(String(msg));
    }
  }

  private getDbPath(): string {
    return join(
      homedir(),
      ".gemini",
      "antigravity-cli",
      "conversation_summaries.db"
    );
  }
}
