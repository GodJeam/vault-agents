import { isAbsolute, join } from "path";
import { copyFile, unlink } from "fs/promises";
import { redact } from "../../core/redact";
import type {
  AgentProvider,
  ProviderDescriptor,
  RunnerHost,
} from "../../core/provider";
import type {
  EngineType,
  FinishInfo,
  ModelCatalogEntry,
  RunHandle,
  RunRequest,
  SessionInfo,
  StreamCallbacks,
  UsageStats,
  UsageWindow,
} from "../../core/types";
import { DEFAULT_ENGINE_CONFIGS } from "../../core/types";
import { buildGenericCatalog, sortEfforts } from "../../core/modelCatalog";
import { substitute } from "../../i18n";
import {
  BaseCliRunner,
  MAX_STREAM_LINE_BYTES,
  parseSqliteChanges,
  replaceFileSafely,
  restrictFilePermissions,
} from "../base";
import { AGENT_ICON_IDS } from "../../shared/agentIcons";
import type {
  OpencodeEvent,
  OpencodeModelInfo,
  OpencodeMessageInfo,
} from "./types";

/** Used when the model catalogue cannot be queried. */
const DEFAULT_CONTEXT_LIMIT = 128_000;

export const OPENCODE_DESCRIPTOR: ProviderDescriptor = {
  id: "opencode",
  displayName: "OpenCode CLI",
  shortName: "Opencode",
  icon: AGENT_ICON_IDS.opencode,
  defaultBinary: "opencode",
  defaultModel: "opencode-go/deepseek-v4.1-flash",
  binaryDesc:
    "Command or full path to the opencode executable. Usually 'opencode' " +
    "is enough if it is on your PATH.",
  modelDesc:
    "Pick a model from the opencode list. Default uses the OpenCode " +
    "Go provider.",
  included: false,
  supportsSessions: "api",
  supportsUsageStats: true,
  supportsDbCleanup: true,
  effortConfig: {
    mode: "hash-variant",
  },
  options: [
    {
      key: "agent",
      label: "Agent",
      desc:
        "The opencode agent to use (e.g. build, plan). " +
        "Leave empty for the default.",
      type: "text",
      placeholder: "e.g. build",
      default: "",
    },
  ],
};

export interface OpencodeStreamState {
  textParts: Map<string, string>;
  reasoningParts: Map<string, string>;
}

export class OpencodeRunner extends BaseCliRunner implements AgentProvider {
  readonly descriptor = OPENCODE_DESCRIPTOR;
  readonly id: EngineType = "opencode";
  readonly displayName = "OpenCode CLI";
  readonly engine: EngineType = "opencode";
  readonly included = false;

  private contextLimitCache = new Map<string, number>();
  private contextLimitFailedAt = new Map<string, number>();
  private cachedModels: string[] | null = null;
  private cachedCatalog: ModelCatalogEntry[] | null = null;
  private cachedModelsBin = "";
  private inflightModels: Promise<string[]> | null = null;
  private inflightModelsBin = "";
  private cachedDbPath: string | null | undefined = undefined;
  private cachedDbBin = "";
  private cachedDbFailedAt = 0;

  constructor(plugin: RunnerHost) {
    super(plugin);
  }

  private getConfig() {
    return this.plugin.getEngineConfig("opencode");
  }

  private getBin(): string {
    return this.resolveBinaryPath(this.getConfig().binary || "opencode");
  }

  override invalidateBinaryCache(): void {
    super.invalidateBinaryCache();
    this.cachedModels = null;
    this.cachedCatalog = null;
    this.cachedModelsBin = "";
  }

  getModelCacheKey(): string {
    return this.getBin();
  }

  getCachedModelCatalog(): ModelCatalogEntry[] {
    const bin = this.getBin();
    if (this.cachedCatalog && this.cachedModelsBin === bin) {
      return this.cachedCatalog;
    }
    return [];
  }

  async getVersion(): Promise<string> {
    return this.fetchCliVersion(this.getBin(), "opencode");
  }

  async listModels(forceRefresh = false): Promise<string[]> {
    const bin = this.getBin();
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
    return this.getCachedModelCatalog();
  }

  private async fetchModelsInternal(bin: string): Promise<string[]> {
    // 1. Fast path: `opencode api GET /api/model` (~0.3s vs ~10s for `opencode models`)
    // Also gives display names, exact context limits, and supported `#variant` efforts.
    try {
      const apiOut = await this.execCli(bin, ["api", "GET", "/api/model"]);
      const parsed = JSON.parse(apiOut) as { data?: OpencodeModelInfo[] };
      const rawList = Array.isArray(parsed.data) ? parsed.data : [];
      const catalog: ModelCatalogEntry[] = [];
      const ids: string[] = [];
      const seen = new Set<string>();

      for (const m of rawList) {
        if (m.enabled === false) continue;
        const modelID = (m.modelID || m.id || "").trim();
        if (!modelID) continue;
        const providerID = (m.providerID || "").trim();
        const fullId =
          providerID && !modelID.includes("/")
            ? `${providerID}/${modelID}`
            : modelID;
        if (seen.has(fullId)) continue;
        seen.add(fullId);

        const ctx =
          typeof m.limit?.context === "number" && m.limit.context > 0
            ? m.limit.context
            : undefined;
        if (ctx) {
          this.contextLimitCache.set(fullId, ctx);
        }
        const variants = Array.isArray(m.variants)
          ? sortEfforts(
              m.variants
                .map((v) => (typeof v?.id === "string" ? v.id : ""))
                .filter(Boolean)
            )
          : [];
        const slashIdx = fullId.indexOf("/");
        const group =
          providerID || (slashIdx > 0 ? fullId.slice(0, slashIdx) : "Models");
        const label =
          (typeof m.name === "string" && m.name.trim()) ||
          (slashIdx > 0 ? fullId.slice(slashIdx + 1) : fullId);

        ids.push(fullId);
        catalog.push({
          id: fullId,
          label,
          group,
          efforts: variants,
          ...(ctx ? { contextLimit: ctx } : {}),
        });
      }

      if (ids.length > 0) {
        catalog.sort(
          (a, b) =>
            (a.group || "").localeCompare(b.group || "") ||
            a.label.localeCompare(b.label)
        );
        ids.sort();
        this.cachedModels = ids;
        this.cachedCatalog = catalog;
        this.cachedModelsBin = bin;
        return ids;
      }
    } catch {
      // Fall back to `opencode models` CLI when server/API is unavailable
    }

    const out = await this.execCli(bin, ["models"]);
    const models = out
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^[a-zA-Z0-9_.:/+-]+$/.test(l))
      .sort();
    this.cachedModels = models;
    this.cachedCatalog = buildGenericCatalog(models, {
      contextLimits: this.contextLimitCache,
    });
    this.cachedModelsBin = bin;
    return models;
  }

  async listSessions(): Promise<SessionInfo[]> {
    const sessions: SessionInfo[] = [];
    const seenIds = new Set<string>();

    // 1. Query opencode.db directly via sqlite3 (returns all sessions
    // regardless of process cwd and avoids CLI stdout truncation)
    const dbPath = await this.getDbPath();
    if (dbPath) {
      for (const table of ["session_v2", "session"]) {
        try {
          const jsonQuery = [
            "SELECT id, COALESCE(title, '') AS title,",
            "time_updated, time_created, project_id, directory",
            `FROM ${table} ORDER BY time_updated DESC LIMIT 60`,
          ].join(" ");
          const out = await this.execSqliteJson(dbPath, jsonQuery);
          const rows = JSON.parse(out.trim() || "[]") as Array<{
            id?: string;
            title?: string;
            time_updated?: number;
            time_created?: number;
            project_id?: string;
            directory?: string;
          }>;
          for (const row of rows) {
            const id = row.id?.trim();
            if (!id || seenIds.has(id)) continue;
            const rawTitle = row.title?.trim() || "";
            const updated = Number(row.time_updated);
            const created = Number(row.time_created);
            sessions.push({
              id,
              title: rawTitle || this.fallbackSessionTitle(id),
              updated: Number.isFinite(updated) && updated > 0 ? updated : Date.now(),
              created: Number.isFinite(created) && created > 0 ? created : undefined,
              projectId: row.project_id?.trim() || undefined,
              directory: row.directory?.trim() || undefined,
              engine: "opencode",
            });
            seenIds.add(id);
          }
          if (sessions.length > 0) break;
        } catch {
          try {
            const query = [
              "SELECT id,",
              "replace(replace(COALESCE(title, ''), char(10), ' '), '|', ' '),",
              "time_updated, time_created, project_id, directory",
              `FROM ${table} ORDER BY time_updated DESC LIMIT 60`,
            ].join(" ");
            const out = await this.execSqlite(dbPath, query);
            for (const line of out.trim().split(/\r?\n/)) {
              if (!line.trim()) continue;
              const parts = line.split("|");
              const id = parts[0]?.trim();
              if (!id || seenIds.has(id)) continue;
              const rawTitle = parts[1]?.trim() || "";
              const updated = parseInt(parts[2]?.trim() || "", 10);
              const created = parseInt(parts[3]?.trim() || "", 10);
              const projectId = parts[4]?.trim() || undefined;
              const directory = parts[5]?.trim() || undefined;
              sessions.push({
                id,
                title: rawTitle || this.fallbackSessionTitle(id),
                updated: !isNaN(updated) && updated > 0 ? updated : Date.now(),
                created: !isNaN(created) && created > 0 ? created : undefined,
                projectId,
                directory,
                engine: "opencode",
              });
              seenIds.add(id);
            }
            if (sessions.length > 0) break;
          } catch {
            // Try next table or fallback
          }
        }
      }
    }

    // 2. Fallback to CLI `opencode session list --format json` (with vault cwd)
    if (sessions.length === 0) {
      try {
        const cwd = this.getVaultPath() ?? undefined;
        const out = await this.execCli(
          this.getBin(),
          ["session", "list", "--format", "json"],
          cwd
        );
        const arr = JSON.parse(out);
        if (Array.isArray(arr)) {
          for (const item of arr as SessionInfo[]) {
            if (!item?.id || seenIds.has(item.id)) continue;
            sessions.push({
              ...item,
              title: item.title?.trim() || this.fallbackSessionTitle(item.id),
              engine: "opencode",
            });
            seenIds.add(item.id);
          }
        }
      } catch {
        // Ignore and fall through to Obsidian history
      }
    }

    // 3. Ensure any OpenCode sessions saved in Obsidian histories are included
    sessions.push(...this.listHistorySessions("opencode", seenIds, /^ses_/));

    return sessions;
  }

  private fallbackSessionTitle(sessionId: string): string {
    const msgs = this.plugin.getHistory(sessionId);
    const firstUser = msgs.find((m) => m.role === "user" && m.text.trim());
    if (firstUser) {
      const clean = firstUser.text.trim().replace(/\s+/g, " ");
      return clean.length > 48 ? clean.slice(0, 45) + "…" : clean;
    }
    return sessionId;
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    const dbPath = await this.getDbPath();
    if (dbPath) {
      const safeTitle = this.sqlEscape(title);
      const safeId = this.sqlEscape(sessionId);
      let updatedDb = false;
      for (const table of ["session_v2", "session"]) {
        try {
          const query =
            `UPDATE ${table} SET title = '${safeTitle}' ` +
            `WHERE id = '${safeId}'; SELECT changes();`;
          const out = await this.execSqlite(dbPath, query);
          if (parseSqliteChanges(out) > 0) updatedDb = true;
        } catch {
          // Ignore if table doesn't exist
        }
      }
      if (updatedDb) return;
    }
    await this.execCli(this.getBin(), [
      "api",
      "PATCH",
      `/api/session/${encodeURIComponent(sessionId)}`,
      "-d",
      JSON.stringify({ title }),
    ]);
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.execCli(this.getBin(), ["session", "delete", sessionId]);
    } catch (e) {
      const msg = (e as Error)?.message ?? "";
      if (/not found|no such session|ENOENT/i.test(msg)) return;
      throw e;
    }
  }

  async getModelContextLimit(model: string): Promise<number> {
    const cached = this.contextLimitCache.get(model);
    if (cached !== undefined) return cached;
    const failedAt = this.contextLimitFailedAt.get(model);
    if (failedAt !== undefined && Date.now() - failedAt < 60_000) {
      return DEFAULT_CONTEXT_LIMIT;
    }
    let limit = 0;
    try {
      limit = await this.fetchModelContextLimit(model);
    } catch {
      limit = 0;
    }
    if (limit > 0) {
      this.contextLimitCache.set(model, limit);
      this.contextLimitFailedAt.delete(model);
      return limit;
    }
    this.contextLimitFailedAt.set(model, Date.now());
    return DEFAULT_CONTEXT_LIMIT;
  }

  /**
   * Query the local OpenCode API for the model catalogue and read
   * `limit.context`.
   */
  private async fetchModelContextLimit(model: string): Promise<number> {
    const out = await this.execCli(this.getBin(), ["api", "GET", "/api/model"]);
    const parsed = JSON.parse(out) as { data?: OpencodeModelInfo[] };
    const models = Array.isArray(parsed.data) ? parsed.data : [];
    const target = model.split("#")[0];
    const slash = target.indexOf("/");
    const wantProvider = slash >= 0 ? target.slice(0, slash) : "";
    const wantModel = slash >= 0 ? target.slice(slash + 1) : target;
    const match = models.find(
      (m) =>
        (m.providerID === wantProvider && m.modelID === wantModel) ||
        m.modelID === target ||
        m.id === target
    );
    const ctx = match?.limit?.context;
    return typeof ctx === "number" && ctx > 0 ? ctx : 0;
  }

  async getSessionTokens(sessionId: string): Promise<{
    input: number;
    output: number;
    totalInput?: number;
    totalOutput?: number;
    totalTokens?: number;
    totalCost?: number;
  }> {
    let ctxInput = 0;
    let ctxOutput = 0;
    let totalInput = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let totalCost = 0;
    let foundDb = false;

    // 1. Query sqlite3 directly for the latest assistant message's context
    // breakdown AND the cumulative session totals across all steps
    const dbPath = await this.getDbPath();
    if (dbPath) {
      for (const table of ["session_message", "message"]) {
        try {
          const safeId = this.sqlEscape(sessionId);
          const whereClause =
            table === "session_message"
              ? `session_id = '${safeId}' AND type = 'assistant'`
              : [
                  `session_id = '${safeId}'`,
                  "AND json_extract(data, '$.role') = 'assistant'",
                ].join(" ");
          const orderCol =
            table === "session_message" ? "seq DESC" : "time_created DESC";
          const latestQuery = [
            `SELECT json_extract(data, '$.tokens') FROM ${table}`,
            `WHERE ${whereClause} ORDER BY ${orderCol} LIMIT 5`,
          ].join(" ");
          const out = await this.execSqlite(dbPath, latestQuery);
          for (const line of out.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed === "null") continue;
            const tk = JSON.parse(trimmed) as OpencodeMessageInfo["tokens"];
            if (tk) {
              const inp =
                Number(tk.input ?? 0) +
                Number(tk.cache?.read ?? 0) +
                Number(tk.cache?.write ?? 0);
              const outTok = Number(tk.output ?? 0);
              if (inp > 0 || outTok > 0) {
                ctxInput = inp;
                ctxOutput = outTok;
                foundDb = true;
                break;
              }
            }
          }
          if (foundDb) {
            const sumQuery = [
              "SELECT",
              "COALESCE(SUM(json_extract(data, '$.tokens.input')), 0),",
              "COALESCE(SUM(json_extract(data, '$.tokens.output')), 0),",
              "COALESCE(SUM(json_extract(data, '$.tokens.reasoning')), 0),",
              "COALESCE(SUM(json_extract(data, '$.cost')), 0)",
              `FROM ${table} WHERE ${whereClause}`,
            ].join(" ");
            const sumOut = await this.execSqlite(dbPath, sumQuery);
            const parts = sumOut.trim().split("|");
            totalInput = Number(parts[0] || 0);
            totalOutput = Number(parts[1] || 0);
            totalReasoning = Number(parts[2] || 0);
            totalCost = Number(parts[3] || 0);
            return {
              input: ctxInput,
              output: ctxOutput,
              totalInput,
              totalOutput,
              totalTokens: totalInput + totalOutput + totalReasoning,
              totalCost,
            };
          }
        } catch {
          // Try next table or fallback
        }
      }
    }

    // 2. Fallback to saved Obsidian history for this session
    const history = this.plugin.getHistory(sessionId);
    for (let i = history.length - 1; i >= 0; i--) {
      const msg = history[i];
      if (msg.role === "assistant" && msg.tokens) {
        const tk = msg.tokens;
        const input =
          Number(tk.input ?? 0) +
          Number(tk.cache?.read ?? 0) +
          Number(tk.cache?.write ?? 0);
        const output = Number(tk.output ?? 0);
        if (input > 0 || output > 0) {
          return { input, output };
        }
      }
    }

    // 3. Final fallback: small /api/session/{id}/message response
    try {
      const out = await this.execCli(this.getBin(), [
        "api",
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/message`,
      ]);
      const parsed = JSON.parse(out) as { data?: OpencodeMessageInfo[] };
      const messages = Array.isArray(parsed.data) ? parsed.data : [];
      for (let i = messages.length - 1; i >= 0; i--) {
        const tk = messages[i]?.tokens;
        if (tk) {
          const input =
            Number(tk.input ?? 0) +
            Number(tk.cache?.read ?? 0) +
            Number(tk.cache?.write ?? 0);
          return { input, output: Number(tk.output ?? 0) };
        }
      }
    } catch {
      // Ignore
    }
    return { input: 0, output: 0 };
  }

  async pruneOversizedParts(force = false, ignoreAge = false): Promise<void> {
    const s = this.plugin.settings;
    if (!s.dbAutoCleanup && !force) return;
    if (!force && this.activeProcs.size > 0) return;
    const dbPath = await this.getDbPath();
    if (!dbPath) return;
    const maxBytes = Math.max(1, s.dbCleanupMaxMB || 5) * 1024 * 1024;
    const ageDays = Math.max(0, s.dbCleanupAgeDays ?? 7);
    const cutoffMs = Date.now() - ageDays * 86400 * 1000;
    const q = [
      'DELETE FROM part WHERE data LIKE \'%"type":"file%\'',
      `AND length(CAST(data AS BLOB)) > ${maxBytes}`,
      ignoreAge ? "" : `AND time_created < ${cutoffMs}`,
    ]
      .filter(Boolean)
      .join(" ");
    try {
      await this.backupSqliteDb(dbPath, dbPath + ".bak");
    } catch (e) {
      console.debug(
        "[vault-agents] could not back up opencode.db:",
        redact(e)
      );
    }
    try {
      await this.execSqlite(dbPath, q);
    } catch (e) {
      console.debug("[vault-agents] pruneOversizedParts skipped:", redact(e));
    }
  }

  /**
   * Create a WAL-safe backup using SQLite `VACUUM INTO` into a temporary file
   * and atomically move it into place, falling back to a plain file copy if
   * `sqlite3` is unavailable or fails.
   */
  private async backupSqliteDb(dbPath: string, backupPath: string): Promise<void> {
    const tmpBackup = `${backupPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await this.execSqlite(
        dbPath,
        `VACUUM INTO '${this.sqlEscape(tmpBackup)}';`
      );
      await restrictFilePermissions(tmpBackup);
      await replaceFileSafely(tmpBackup, backupPath);
      return;
    } catch {
      await unlink(tmpBackup).catch(() => {});
    }
    await copyFile(dbPath, backupPath);
    await restrictFilePermissions(backupPath);
  }

  private async getDbPath(): Promise<string | null> {
    const bin = this.getBin();
    if (this.cachedDbBin === bin) {
      if (this.cachedDbPath) return this.cachedDbPath;
      if (
        this.cachedDbPath === null &&
        Date.now() - this.cachedDbFailedAt < 60_000
      ) {
        return null;
      }
    }
    try {
      const out = await this.execCli(bin, ["debug", "paths"]);
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/^\s*db\s+(.+\.db)\s*$/);
        if (m) {
          this.cachedDbPath = m[1].trim();
          this.cachedDbBin = bin;
          this.cachedDbFailedAt = 0;
          return this.cachedDbPath;
        }
      }
    } catch {
      // ignore
    }
    this.cachedDbPath = null;
    this.cachedDbBin = bin;
    this.cachedDbFailedAt = Date.now();
    return null;
  }

  async getUsageStats(): Promise<UsageStats> {
    const now = Date.now();
    const [h5, week, month] = await Promise.all([
      this.fetchUsageWindow(now - 5 * 3600 * 1000, now),
      this.fetchUsageWindow(now - 7 * 24 * 3600 * 1000, now),
      this.fetchUsageWindow(now - 30 * 24 * 3600 * 1000, now),
    ]);
    const zero = (): UsageWindow => ({ input: 0, output: 0, cost: 0 });
    return {
      h5: h5 ?? zero(),
      week: week ?? zero(),
      month: month ?? zero(),
    };
  }

  private async fetchUsageWindow(
    from: number,
    to: number
  ): Promise<UsageWindow | null> {
    try {
      const out = await this.execCli(this.getBin(), [
        "api",
        "GET",
        "/api/experimental/session/stats",
        "--param",
        `from=${from}`,
        "--param",
        `to=${to}`,
      ]);
      const parsed = JSON.parse(out) as {
        data?: {
          tokens?: { input?: number; output?: number };
          cost?: number;
        };
      };
      const d = parsed.data ?? {};
      return {
        input: Number(d.tokens?.input ?? 0),
        output: Number(d.tokens?.output ?? 0),
        cost: Number(d.cost ?? 0),
      };
    } catch {
      return null;
    }
  }

  /**
   * Build CLI arguments for an OpenCode invocation (exposed for testing)
   */
  public buildArgs(req: RunRequest): string[] {
    const s = this.plugin.settings;
    const cfg = this.getConfig();
    const cwd = req.cwd ?? this.getVaultPath() ?? undefined;
    const args = ["run", "--format", "json"];

    const sid = req.sessionId !== undefined ? req.sessionId : s.sessionId;
    if (sid && /^ses/.test(sid)) {
      args.push("--session", sid);
    }

    const model = cfg.model || DEFAULT_ENGINE_CONFIGS.opencode.model;
    args.push("--model", model);

    const agent = cfg.options.agent ?? "";
    if (agent) args.push("--agent", agent);
    if (s.autoApprove) args.push("--auto");
    if (s.showThinking) args.push("--thinking");

    // IMPORTANT: prompt must precede --file flags
    args.push(req.prompt);
    for (const f of req.fileAttachments) {
      const fullPath = !isAbsolute(f) && cwd ? join(cwd, f) : f;
      args.push("--file", fullPath);
    }
    return args;
  }

  private createStreamState(): OpencodeStreamState {
    return {
      textParts: new Map(),
      reasoningParts: new Map(),
    };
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
    const args = this.buildArgs({ ...req, cwd });
    const bin = this.getBin();
    const state = this.createStreamState();

    return this.spawnJsonlStream(
      bin,
      args,
      cwd,
      (line) => this.handleLine(line, cb, state),
      cb
    );
  }

  public handleLine(
    line: string,
    cb: StreamCallbacks,
    state: OpencodeStreamState = this.createStreamState()
  ): void {
    if (line.length > MAX_STREAM_LINE_BYTES) {
      cb.onRaw?.(`[omitted event of ${line.length} bytes]\n`);
      return;
    }
    let ev: OpencodeEvent;
    try {
      ev = JSON.parse(line);
    } catch {
      cb.onRaw?.(line + "\n");
      return;
    }

    const sid = typeof ev.sessionID === "string" ? ev.sessionID : undefined;
    if (sid) cb.onSession(sid);

    const type = ev.type;
    const part = ev.part;
    switch (type) {
      case "step_start":
        cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
        break;
      case "text":
        if (part?.type === "text" && typeof part.text === "string") {
          const partId = String(part.id ?? "0");
          state.textParts.set(partId, part.text);
          const combined = Array.from(state.textParts.values())
            .filter((s) => s.length > 0)
            .join("\n\n");
          cb.onActivity?.(this.plugin.t("Writing response..."));
          cb.onText(combined, partId);
        }
        break;
      case "reasoning":
        if (typeof part?.text === "string") {
          const partId = String(part.id ?? "0");
          state.reasoningParts.set(partId, part.text);
          const combined = Array.from(state.reasoningParts.values())
            .filter((s) => s.length > 0)
            .join("\n\n");
          cb.onActivity?.(this.plugin.t("Thinking..."));
          cb.onReasoning(combined, partId);
        }
        break;
      case "tool_use":
        if (part?.type === "tool") {
          const toolName = String(part.tool || "tool");
          const rawState = String(part.state?.status || "completed");
          const input = part.state?.input;
          const startMs = part.state?.time?.start;
          const endMs = part.state?.time?.end;
          const durationMs =
            typeof startMs === "number" &&
            typeof endMs === "number" &&
            endMs >= startMs
              ? endMs - startMs
              : undefined;

          if (toolName === "question" || toolName === "ask_question") {
            const questions = this.parseCommonQuestions(input);
            const qTitle =
              questions[0]?.question || this.plugin.t("Agent question");
            if (questions.length > 0) {
              cb.onQuestion?.(questions);
            }
            cb.onActivity?.(this.plugin.t("Waiting for your answer..."));
            cb.onStep({
              id: String(part.callID || part.id || "step-" + Date.now()),
              tool: toolName,
              title: qTitle,
              state: "completed",
              input,
              output: part.state?.output,
              durationMs,
            });
            break;
          }

          const title = this.extractCommonToolTitle(
            toolName,
            input,
            part.state?.title
          );
          if (rawState === "running") {
            cb.onActivity?.(substitute(this.plugin.t("Running: $1"), title));
          } else {
            cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
          }

          cb.onStep({
            id: String(part.callID || part.id || "step-" + Date.now()),
            tool: toolName,
            title,
            state: rawState,
            input,
            output: part.state?.output,
            durationMs,
          });
        }
        break;
      case "step_finish": {
        const tk = part?.tokens;
        let normalizedTokens: FinishInfo["tokens"] | undefined;
        if (tk) {
          const input = Number(tk.input ?? 0);
          const output = Number(tk.output ?? 0);
          const reasoning = Number(tk.reasoning ?? 0);
          const rawTotal = Number(tk.total ?? 0);
          const total = rawTotal > 0 ? rawTotal : input + output + reasoning;
          normalizedTokens = {
            ...tk,
            input,
            output,
            reasoning,
            total,
          };
        }
        cb.onFinish({
          tokens: normalizedTokens,
          cost: typeof part?.cost === "number" ? part.cost : undefined,
        });
        break;
      }
      case "error":
        cb.onError(this.errorMessage(ev.error));
        break;
      default:
        break;
    }

    // Fallback: reasoning part inside other event types
    if (
      type !== "reasoning" &&
      part?.type === "reasoning" &&
      typeof part?.text === "string"
    ) {
      const partId = String(part.id ?? "0");
      state.reasoningParts.set(partId, part.text);
      const combined = Array.from(state.reasoningParts.values())
        .filter((s) => s.length > 0)
        .join("\n\n");
      cb.onActivity?.(this.plugin.t("Thinking..."));
      cb.onReasoning(combined, partId);
    }
  }

  private errorMessage(err: unknown): string {
    if (!err) return this.plugin.t("Unknown error");
    const e = err as { data?: { message?: string }; message?: string };
    const msg = e.data?.message || e.message || JSON.stringify(err);
    return String(msg);
  }
}
