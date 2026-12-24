import { existsSync, readdirSync, readFileSync } from "fs";
import { basename, extname, isAbsolute, join } from "path";
import { homedir } from "os";
import type {
  AgentProvider,
  ProviderDescriptor,
  RunnerHost,
} from "../../core/provider";
import type {
  EngineConfig,
  EngineType,
  ModelCatalogEntry,
  RunHandle,
  RunRequest,
  SessionInfo,
  StreamCallbacks,
  UsageStats,
} from "../../core/types";
import { sortEfforts } from "../../core/modelCatalog";
import { redact } from "../../core/redact";
import { AGENT_ICON_IDS } from "../../shared/agentIcons";
import { BaseCliRunner, MAX_STREAM_LINE_BYTES } from "../base";
import { runCodexAppServerTurn } from "./appServer";
import type {
  CodexAppServerModel,
  CodexExecEvent,
  CodexExecItem,
  CodexModelsCacheFile,
  CodexStreamState,
} from "./types";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CODEX_DESCRIPTOR: ProviderDescriptor = {
  id: "codex",
  displayName: "Codex CLI (OpenAI)",
  shortName: "Codex",
  icon: AGENT_ICON_IDS.codex,
  defaultBinary: "codex",
  defaultModel: "",
  binaryDesc:
    "Command or full path to the codex executable. Usually 'codex' " +
    "is enough if it is on your PATH.",
  modelDesc:
    "Leave on default to use your ~/.codex/config.toml model, or pick " +
    "a model from Codex.",
  included: false,
  supportsSessions: "local-db",
  supportsUsageStats: true,
  supportsDbCleanup: false,
  effortConfig: {
    mode: "option",
    optionKey: "reasoningEffort",
    defaultEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  options: [
    {
      key: "reasoningEffort",
      label: "Reasoning effort",
      desc: "Reasoning effort level passed to Codex.",
      type: "select",
      default: "",
      choices: [
        { value: "", label: "(default)" },
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra high" },
        { value: "max", label: "Max" },
        { value: "ultra", label: "Ultra" },
        { value: "persistent", label: "Persistent" },
      ],
    },
    {
      key: "sandbox",
      label: "Sandbox policy",
      desc: "Sandbox mode used by Codex when auto-approve is off.",
      type: "select",
      default: "",
      choices: [
        { value: "", label: "Default (workspace-write)" },
        { value: "read-only", label: "Read-only" },
        { value: "workspace-write", label: "Workspace write" },
        { value: "danger-full-access", label: "Full access (no sandbox)" },
      ],
    },
    {
      key: "profile",
      label: "Profile",
      desc: "Optional Codex config profile (~/.codex/<name>.config.toml).",
      type: "text",
      placeholder: "e.g. work",
      default: "",
    },
  ],
};

const CODEX_FALLBACK_CATALOG: ModelCatalogEntry[] = [
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3-Astra",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    contextLimit: 272_000,
  },
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2-Sol",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    contextLimit: 500_000,
  },
  {
    id: "gpt-6.1-terra",
    label: "GPT-6.1 Terra",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    contextLimit: 500_000,
  },
  {
    id: "gpt-5.4",
    label: "GPT-5.4",
    efforts: ["low", "medium", "high", "xhigh"],
    contextLimit: 1_050_000,
  },
];

/**
 * Parse `~/.codex/models_cache.json` into structured ModelCatalogEntry records.
 */
export function parseCodexModelsCache(
  rawJson: string
): { entries: ModelCatalogEntry[]; contextBySlug: Map<string, number> } {
  const entries: ModelCatalogEntry[] = [];
  const contextBySlug = new Map<string, number>();
  const seen = new Set<string>();
  try {
    const parsed = JSON.parse(rawJson) as CodexModelsCacheFile;
    if (!Array.isArray(parsed?.models)) return { entries, contextBySlug };
    for (const m of parsed.models) {
      const slug = typeof m?.slug === "string" ? m.slug.trim() : "";
      if (!slug) continue;
      if (
        typeof m.context_window === "number" &&
        Number.isFinite(m.context_window) &&
        m.context_window > 0
      ) {
        contextBySlug.set(slug, Math.round(m.context_window));
      }
      if (m.visibility === "hide" || seen.has(slug)) continue;
      seen.add(slug);
      const rawEfforts = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels
            .map((r) => (typeof r === "string" ? r : r?.effort || ""))
            .filter(Boolean)
        : [];
      const efforts = sortEfforts(rawEfforts);
      entries.push({
        id: slug,
        label:
          (typeof m.display_name === "string" && m.display_name.trim()) || slug,
        efforts: efforts.length > 0 ? efforts : undefined,
        contextLimit: contextBySlug.get(slug),
      });
    }
  } catch {
    // Ignore malformed cache files
  }
  return { entries, contextBySlug };
}

/**
 * Parse `model/list` entries returned by `codex app-server --stdio`.
 */
export function parseCodexAppServerModels(
  models: CodexAppServerModel[],
  contextBySlug?: Map<string, number>
): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const m of models) {
    if (m.hidden) continue;
    const id = (m.model || m.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawEfforts = Array.isArray(m.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts
          .map((r) => (typeof r === "string" ? r : r?.reasoningEffort || ""))
          .filter(Boolean)
      : [];
    const efforts = sortEfforts(rawEfforts);
    entries.push({
      id,
      label: (m.displayName || "").trim() || id,
      efforts: efforts.length > 0 ? efforts : undefined,
      contextLimit: contextBySlug?.get(id),
    });
  }
  return entries;
}

export class CodexRunner extends BaseCliRunner implements AgentProvider {
  readonly descriptor = CODEX_DESCRIPTOR;
  readonly id: EngineType = "codex";
  readonly displayName = CODEX_DESCRIPTOR.displayName;
  readonly engine: EngineType = "codex";
  readonly included = CODEX_DESCRIPTOR.included;
  readonly costNote = CODEX_DESCRIPTOR.costNote;

  private cachedModels: string[] | null = null;
  private cachedCatalog: ModelCatalogEntry[] | null = null;
  private cachedModelsBin = "";
  private inflightModels: Promise<string[]> | null = null;
  private contextLimits = new Map<string, number>();
  private appServerUnsupportedBins = new Set<string>();

  constructor(plugin: RunnerHost) {
    super(plugin);
  }

  private getConfig(): EngineConfig {
    return this.plugin.getEngineConfig("codex");
  }

  private getBin(): string {
    return this.resolveBinaryPath(this.getConfig().binary || "codex");
  }

  private getCodexHome(): string {
    const envHome = process.env.CODEX_HOME?.trim();
    return envHome || join(homedir(), ".codex");
  }

  private getStateDbPath(): string | null {
    const dir = this.getCodexHome();
    if (!existsSync(dir)) return null;
    try {
      const files = readdirSync(dir);
      let bestVersion = -1;
      let bestFile: string | null = null;
      for (const f of files) {
        const m = f.match(/^state_(\d+)\.sqlite$/);
        if (m) {
          const v = parseInt(m[1], 10);
          if (v > bestVersion) {
            bestVersion = v;
            bestFile = join(dir, f);
          }
        }
      }
      if (bestFile) return bestFile;
      const fallback = join(dir, "state.sqlite");
      if (existsSync(fallback)) return fallback;
    } catch {
      // ignore
    }
    return null;
  }

  private loadLocalModelsCache(): {
    entries: ModelCatalogEntry[];
    contextBySlug: Map<string, number>;
  } {
    const cachePath = join(this.getCodexHome(), "models_cache.json");
    if (!existsSync(cachePath)) {
      return { entries: [], contextBySlug: new Map() };
    }
    try {
      const parsed = parseCodexModelsCache(readFileSync(cachePath, "utf-8"));
      for (const [slug, ctx] of parsed.contextBySlug) {
        this.contextLimits.set(slug, ctx);
      }
      return parsed;
    } catch {
      return { entries: [], contextBySlug: new Map() };
    }
  }

  override invalidateBinaryCache(): void {
    super.invalidateBinaryCache();
    this.cachedModels = null;
    this.cachedCatalog = null;
    this.cachedModelsBin = "";
    this.inflightModels = null;
    this.contextLimits.clear();
    this.appServerUnsupportedBins.clear();
  }

  getVersion(): Promise<string> {
    return this.fetchCliVersion(this.getBin(), "codex");
  }

  getCachedModelCatalog(): ModelCatalogEntry[] {
    if (this.cachedCatalog && this.cachedCatalog.length > 0) {
      return this.cachedCatalog;
    }
    const local = this.loadLocalModelsCache();
    if (local.entries.length > 0) {
      this.cachedCatalog = local.entries;
      this.cachedModels = local.entries.map((e) => e.id);
      return local.entries;
    }
    return [];
  }

  getFallbackModelCatalog(): ModelCatalogEntry[] {
    const local = this.loadLocalModelsCache();
    if (local.entries.length > 0) return local.entries;
    return CODEX_FALLBACK_CATALOG;
  }

  getModelCacheKey(): string {
    return this.getBin();
  }

  async listModelCatalog(forceRefresh = false): Promise<ModelCatalogEntry[]> {
    await this.listModels(forceRefresh);
    return this.cachedCatalog ?? this.getFallbackModelCatalog();
  }

  private queryAppServerModels(
    bin: string,
    timeoutMs = 8_000
  ): Promise<CodexAppServerModel[]> {
    return new Promise((resolve, reject) => {
      const child = this.spawnBinary(
        bin,
        ["app-server", "--stdio"],
        undefined,
        undefined,
        "pipe"
      );
      child.stdin?.on("error", () => {});
      child.stdout?.setEncoding("utf8");
      let settled = false;
      let buf = "";

      const finish = (err: Error | null, models: CodexAppServerModel[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        this.killProc(child, false);
        if (err) reject(err);
        else resolve(models);
      };

      const timer = setTimeout(() => {
        finish(new Error("codex app-server model/list timed out"), []);
      }, timeoutMs);
      timer.unref?.();

      const writeMsg = (obj: Record<string, unknown>) => {
        try {
          child.stdin?.write(JSON.stringify(obj) + "\n");
        } catch {
          // ignore
        }
      };

      child.stdout?.on("data", (chunk: string | Buffer) => {
        if (settled) return;
        buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as {
              id?: number;
              result?: { data?: CodexAppServerModel[] };
              error?: { message?: string };
            };
            if (msg.id === 1) {
              if (msg.error) {
                finish(new Error(msg.error.message || "init failed"), []);
                return;
              }
              writeMsg({ jsonrpc: "2.0", method: "initialized" });
              writeMsg({
                jsonrpc: "2.0",
                id: 2,
                method: "model/list",
                params: {},
              });
            } else if (msg.id === 2) {
              if (msg.error) {
                finish(new Error(msg.error.message || "model/list failed"), []);
                return;
              }
              const data = Array.isArray(msg.result?.data)
                ? msg.result!.data!
                : [];
              finish(null, data);
              return;
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      });

      child.on("error", (e: NodeJS.ErrnoException) => {
        finish(new Error(this.spawnErrorMessage(e)), []);
      });
      child.on("close", () => {
        if (!settled) {
          finish(new Error("codex app-server closed before model/list"), []);
        }
      });

      writeMsg({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "vault-agents", version: "0.7.3" } },
      });
    });
  }

  async listModels(forceRefresh = false): Promise<string[]> {
    const bin = this.getBin();
    if (!forceRefresh && this.cachedModels && this.cachedModelsBin === bin) {
      return this.cachedModels;
    }
    if (!forceRefresh && this.inflightModels) {
      return this.inflightModels;
    }

    const req = this.fetchModelsInternal(bin, forceRefresh).finally(() => {
      if (this.inflightModels === req) this.inflightModels = null;
    });
    this.inflightModels = req;
    return req;
  }

  private async fetchModelsInternal(
    bin: string,
    forceRefresh: boolean
  ): Promise<string[]> {
    const local = this.loadLocalModelsCache();

    // Fast path: use local models_cache.json unless caller explicitly asked for a live refresh
    if (!forceRefresh && local.entries.length > 0) {
      this.cachedCatalog = local.entries;
      this.cachedModels = local.entries.map((e) => e.id);
      this.cachedModelsBin = bin;
      return this.cachedModels;
    }

    // Live refresh via `codex app-server --stdio` `model/list`
    try {
      const liveModels = await this.queryAppServerModels(bin);
      const entries = parseCodexAppServerModels(
        liveModels,
        local.contextBySlug
      ).map((e) => ({
        ...e,
        contextLimit:
          e.contextLimit ?? this.estimateModelContextLimit(e.id, 272_000),
      }));
      if (entries.length > 0) {
        for (const e of entries) {
          if (e.contextLimit) this.contextLimits.set(e.id, e.contextLimit);
        }
        this.cachedCatalog = entries;
        this.cachedModels = entries.map((e) => e.id);
        this.cachedModelsBin = bin;
        return this.cachedModels;
      }
    } catch {
      // Fall back to local cache or static fallback catalog
    }

    const fallback =
      local.entries.length > 0 ? local.entries : CODEX_FALLBACK_CATALOG;
    this.cachedCatalog = fallback;
    this.cachedModels = fallback.map((e) => e.id);
    this.cachedModelsBin = bin;
    return this.cachedModels;
  }

  async listSessions(): Promise<SessionInfo[]> {
    const sessions: SessionInfo[] = [];
    const seenIds = new Set<string>();

    const dbPath = this.getStateDbPath();
    if (dbPath && existsSync(dbPath)) {
      try {
        const query = [
          "SELECT id,",
          "COALESCE(NULLIF(name, ''), NULLIF(title, ''), NULLIF(preview, ''), first_user_message, '') AS title,",
          "COALESCE(updated_at_ms, updated_at * 1000) AS updated_ms,",
          "COALESCE(created_at_ms, created_at * 1000) AS created_ms,",
          "cwd AS directory",
          "FROM threads",
          "WHERE COALESCE(archived, 0) = 0",
          "ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC LIMIT 60",
        ].join(" ");
        const out = await this.execSqliteJson(dbPath, query);
        const rows = JSON.parse(out.trim() || "[]") as Array<{
          id?: string;
          title?: string;
          updated_ms?: number;
          created_ms?: number;
          directory?: string;
        }>;
        for (const row of rows) {
          const id = row.id?.trim();
          if (!id || seenIds.has(id)) continue;
          const rawTitle = (row.title || "").trim().replace(/\s+/g, " ");
          const title = rawTitle
            ? rawTitle.length > 48
              ? rawTitle.slice(0, 45) + "…"
              : rawTitle
            : id;
          const upd = Number(row.updated_ms);
          const crt = Number(row.created_ms);
          sessions.push({
            id,
            title,
            updated: Number.isFinite(upd) && upd > 0 ? upd : Date.now(),
            created: Number.isFinite(crt) && crt > 0 ? crt : undefined,
            directory: row.directory?.trim() || undefined,
            engine: "codex",
          });
          seenIds.add(id);
        }
      } catch {
        // Fall through to Obsidian history
      }
    }

    sessions.push(...this.listHistorySessions("codex", seenIds));
    return sessions;
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    const dbPath = this.getStateDbPath();
    if (!dbPath || !existsSync(dbPath)) return;
    try {
      const safeTitle = this.sqlEscape(title);
      const safeId = this.sqlEscape(sessionId);
      const sql = `UPDATE threads SET name = '${safeTitle}', title = '${safeTitle}' WHERE id = '${safeId}';`;
      await this.execSqlite(dbPath, sql);
    } catch {
      // Non-fatal; title is also persisted in Obsidian settings.sessionTitles
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (UUID_RE.test(sessionId)) {
      try {
        await this.execCli(
          this.getBin(),
          ["delete", "--force", "--", sessionId],
          undefined,
          undefined,
          15_000
        );
        return;
      } catch {
        // Fall back to marking archived in state SQLite
      }
    }
    const dbPath = this.getStateDbPath();
    if (!dbPath || !existsSync(dbPath)) return;
    try {
      const safeId = this.sqlEscape(sessionId);
      const nowSec = Math.floor(Date.now() / 1000);
      await this.execSqlite(
        dbPath,
        `UPDATE threads SET archived = 1, archived_at = ${nowSec} WHERE id = '${safeId}';`
      );
    } catch {
      // Ignore if session does not exist in local DB
    }
  }

  async getModelContextLimit(model: string): Promise<number> {
    const target = model.trim() || this.getConfig().model.trim();
    if (target) {
      if (this.contextLimits.size === 0) {
        this.loadLocalModelsCache();
      }
      const exact = this.contextLimits.get(target);
      if (exact && exact > 0) return exact;
    }
    return this.estimateModelContextLimit(target, 272_000);
  }

  async getSessionTokens(sessionId: string): Promise<{
    input: number;
    output: number;
    totalInput?: number;
    totalOutput?: number;
    totalTokens?: number;
    totalCost?: number;
  }> {
    const hist = this.getHistorySessionTokens(sessionId);
    if (hist.input > 0 || hist.output > 0) {
      return hist;
    }
    const dbPath = this.getStateDbPath();
    if (dbPath && existsSync(dbPath)) {
      try {
        const safeId = this.sqlEscape(sessionId);
        const out = await this.execSqliteJson(
          dbPath,
          `SELECT tokens_used FROM threads WHERE id = '${safeId}' LIMIT 1;`
        );
        const rows = JSON.parse(out.trim() || "[]") as Array<{
          tokens_used?: number;
        }>;
        const used = Number(rows[0]?.tokens_used ?? 0);
        if (Number.isFinite(used) && used > 0) {
          return { input: used, output: 0, totalTokens: used };
        }
      } catch {
        // ignore
      }
    }
    return { input: 0, output: 0 };
  }

  async getUsageStats(): Promise<UsageStats> {
    return this.computeHistoryUsageStats("codex");
  }

  private splitAttachments(
    fileAttachments: string[],
    cwd?: string
  ): { imagePaths: string[]; textAttachments: string[] } {
    const imagePaths: string[] = [];
    const textAttachments: string[] = [];
    for (const p of fileAttachments) {
      const fullPath = !isAbsolute(p) && cwd ? join(cwd, p) : p;
      if (IMAGE_EXTS.has(extname(fullPath).toLowerCase())) {
        imagePaths.push(fullPath);
      } else {
        textAttachments.push(p);
      }
    }
    return { imagePaths, textAttachments };
  }

  /**
   * Build `codex exec --json` / `codex exec resume --json` arguments for
   * non-interactive fallback execution and unit testing.
   */
  public buildArgs(req: RunRequest, cwd?: string): string[] {
    const s = this.plugin.settings;
    const cfg = this.getConfig();
    const rawSid = req.sessionId !== undefined ? req.sessionId : s.sessionId;
    const resumeSid =
      rawSid && !/^(?:ses_|hermes-|pi-)/i.test(rawSid) ? rawSid.trim() : "";

    const { imagePaths, textAttachments } = this.splitAttachments(
      req.fileAttachments,
      cwd
    );
    const finalPrompt = this.inlinePromptAttachments(
      req.prompt,
      textAttachments,
      cwd
    );

    const args: string[] = resumeSid
      ? ["exec", "resume", "--json", "--skip-git-repo-check"]
      : ["exec", "--json", "--skip-git-repo-check"];

    if (cfg.model.trim()) {
      args.push("--model", cfg.model.trim());
    }

    const effort = (cfg.options.reasoningEffort || "").trim();
    if (effort && /^[a-z0-9_-]+$/i.test(effort)) {
      args.push("-c", `model_reasoning_effort=${effort}`);
    }

    if (s.autoApprove) {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    } else if (!resumeSid) {
      const sandbox = (cfg.options.sandbox || "").trim() || "workspace-write";
      args.push("-s", sandbox);
    }

    const profile = (cfg.options.profile || "").trim();
    if (profile && !resumeSid) {
      args.push("--profile", profile);
    }

    for (const img of imagePaths) {
      args.push("-i", img);
    }

    if (resumeSid) {
      args.push("--", resumeSid, finalPrompt);
    } else {
      args.push("--", finalPrompt);
    }

    return args;
  }

  private runExecStream(
    req: RunRequest,
    cb: StreamCallbacks,
    cwd: string | undefined,
    bin: string
  ): RunHandle {
    const args = this.buildArgs(req, cwd);
    const streamState: CodexStreamState = {
      textParts: new Map<string, string>(),
      reasoningParts: new Map<string, string>(),
    };
    return this.spawnJsonlStream(
      bin,
      args,
      cwd,
      (line) => this.handleLine(line, cb, streamState),
      cb
    );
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
    const bin = this.resolveBinaryPath(cfg.binary || "codex");

    if (this.appServerUnsupportedBins.has(bin)) {
      return this.runExecStream(req, cb, cwd, bin);
    }

    const s = this.plugin.settings;
    const rawSid = req.sessionId !== undefined ? req.sessionId : s.sessionId;
    const resumeSessionId =
      rawSid && !/^(?:ses_|hermes-|pi-)/i.test(rawSid) ? rawSid.trim() : undefined;

    const { imagePaths, textAttachments } = this.splitAttachments(
      req.fileAttachments,
      cwd
    );
    const finalPrompt = this.inlinePromptAttachments(
      req.prompt,
      textAttachments,
      cwd
    );

    const serverArgs = ["app-server", "--stdio"];
    const child = this.spawnBinary(bin, serverArgs, cwd, undefined, "pipe");

    return runCodexAppServerTurn(
      {
        child,
        cwd: cwd || process.cwd(),
        promptText: finalPrompt,
        imageFiles: imagePaths,
        resumeSessionId,
        modelId: cfg.model.trim() || undefined,
        effort: (cfg.options.reasoningEffort || "").trim() || undefined,
        sandbox: (cfg.options.sandbox || "").trim() || undefined,
        autoApprove: Boolean(s.autoApprove),
        t: (text) => this.plugin.t(text),
        parseQuestions: (inp) => this.parseCommonQuestions(inp),
        killChild: (c, watch) => this.killProc(c, watch),
        spawnErrorMessage: (e) => this.spawnErrorMessage(e),
        onUnsupportedAppServer: () => {
          this.appServerUnsupportedBins.add(bin);
          return this.runExecStream(req, cb, cwd, bin);
        },
      },
      cb
    );
  }

  /**
   * Parse a single JSONL line emitted by `codex exec --json`.
   */
  public handleLine(
    line: string,
    cb: StreamCallbacks,
    streamState: CodexStreamState = {
      textParts: new Map<string, string>(),
      reasoningParts: new Map<string, string>(),
    }
  ): void {
    if (line.length > MAX_STREAM_LINE_BYTES) {
      cb.onRaw?.(`[omitted event of ${line.length} bytes]\n`);
      return;
    }
    let ev: CodexExecEvent;
    try {
      ev = JSON.parse(line);
    } catch {
      cb.onRaw?.(line + "\n");
      return;
    }

    if (ev.type === "thread.started") {
      if (ev.thread_id) cb.onSession(ev.thread_id);
      cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
      return;
    }

    if (ev.type === "turn.started") {
      cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
      return;
    }

    if (
      (ev.type === "item.started" ||
        ev.type === "item.updated" ||
        ev.type === "item.completed") &&
      ev.item
    ) {
      this.handleExecItem(
        ev.item,
        ev.type === "item.completed",
        cb,
        streamState
      );
      return;
    }

    if (ev.type === "turn.completed") {
      const u = ev.usage;
      if (u) {
        const input = Number(u.input_tokens ?? 0);
        const output = Number(u.output_tokens ?? 0);
        const reasoning = Number(u.reasoning_output_tokens ?? 0);
        const total = Number(u.total_tokens ?? 0) || input + output;
        if (total > 0 || input > 0 || output > 0) {
          cb.onFinish({
            tokens: { total, input, output, reasoning },
            cost: 0,
          });
        }
      }
      return;
    }

    if (ev.type === "turn.failed" || ev.type === "error") {
      const msg =
        (typeof ev.error === "string" ? ev.error : ev.error?.message) ||
        ev.message ||
        "Codex error";
      cb.onError(redact(msg));
    }
  }

  private handleExecItem(
    item: CodexExecItem,
    isCompleted: boolean,
    cb: StreamCallbacks,
    streamState: CodexStreamState
  ): void {
    const type = String(item.type || "");
    const itemId = item.id || `codex-item-${Date.now()}`;

    if (type === "agent_message" || type === "agentMessage") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text) {
        streamState.textParts.set(itemId, text);
        const combined = Array.from(streamState.textParts.values()).join("\n\n");
        cb.onActivity?.(this.plugin.t("Writing response..."));
        cb.onText(combined, itemId);
      }
      return;
    }

    if (type === "reasoning") {
      const text =
        (typeof item.text === "string" && item.text.trim()) ||
        [...(item.summary ?? []), ...(item.content ?? [])]
          .filter((s) => typeof s === "string" && s.trim())
          .join("\n")
          .trim();
      if (text) {
        streamState.reasoningParts.set(itemId, text);
        const combined = Array.from(streamState.reasoningParts.values()).join(
          "\n\n"
        );
        cb.onActivity?.(this.plugin.t("Thinking..."));
        cb.onReasoning(combined, itemId);
      }
      return;
    }

    if (type === "error") {
      if (item.message) cb.onError(redact(item.message));
      return;
    }

    const status = String(item.status || "").toLowerCase();
    const state: "running" | "completed" | "error" =
      status === "failed" || status === "declined" || status === "error"
        ? "error"
        : status === "completed" || isCompleted
          ? "completed"
          : "running";

    if (type === "command_execution" || type === "commandExecution") {
      const cmd = (item.command || "").trim();
      cb.onStep({
        id: itemId,
        tool: "run_command",
        title: cmd || "run_command",
        state,
        input: {
          ...(cmd ? { command: cmd } : {}),
          ...(item.cwd ? { cwd: item.cwd } : {}),
        },
        output: item.aggregated_output,
      });
      return;
    }

    if (type === "file_change" || type === "fileChange") {
      const names = (item.changes ?? [])
        .map((c) => (c.path ? basename(c.path) || c.path : ""))
        .filter(Boolean);
      const title =
        names.length === 0
          ? "file_change"
          : names.length <= 3
            ? names.join(", ")
            : `${names.slice(0, 3).join(", ")} (+${names.length - 3})`;
      cb.onStep({
        id: itemId,
        tool: "edit_file",
        title,
        state,
        input: item.changes,
      });
      return;
    }

    if (type === "mcp_tool_call" || type === "mcpToolCall") {
      const tool = item.tool || "mcp";
      cb.onStep({
        id: itemId,
        tool,
        title: item.server ? `${item.server}:${tool}` : tool,
        state,
        input: item.arguments,
        output: item.result ?? item.error,
      });
      return;
    }

    if (type === "web_search" || type === "webSearch") {
      const query = (item.query || "").trim();
      cb.onStep({
        id: itemId,
        tool: "web_search",
        title: query || "web_search",
        state,
        input: query ? { query } : undefined,
      });
    }
  }
}
