import type { ChildProcess } from "child_process";
import type { ProviderDescriptor, RunnerHost } from "../core/provider";
import type {
  AgentQuestion,
  EngineType,
  RunHandle,
  RunRequest,
  SessionInfo,
  StreamCallbacks,
  UsageStats,
} from "../core/types";
import {
  BINARY_MISS_CACHE_TTL_MS,
  BinaryResolver,
  isExecutableFile,
  parseCmdNodeScript,
} from "./shared/binaryResolver";
import {
  MAX_EXEC_OUTPUT_BYTES,
  MAX_EXEC_STDERR_BYTES,
  MAX_STREAM_LINE_BYTES,
  attachJsonlStream,
  collectProcessOutput,
  formatSpawnErrorMessage,
  killProcNow,
  killProcWithWatchdog,
  spawnBinaryProcess,
} from "./shared/processExec";
import { parseSqliteChanges, sqlEscape } from "./shared/sqlite";
import {
  BINARY_EXT_REGEX,
  MAX_INLINE_ATTACHMENT_BYTES,
  MAX_TOTAL_INLINE_ATTACHMENT_BYTES,
  buildAnydocArgs,
  chooseAttachmentMode,
  cleanupTempFiles,
  convertDocumentFile,
  ensurePrivateTempDir,
  getAnydocTempDir,
  inlinePromptAttachmentsHelper,
  replaceFileSafely,
  restrictFilePermissions,
} from "./shared/documentConverter";
import {
  computeHistoryUsageStatsHelper,
  estimateModelContextLimitHelper,
  extractCommonToolTitleHelper,
  getHistorySessionTokensHelper,
  listHistorySessionsHelper,
  parseCommonQuestionsHelper,
} from "./shared/historyHelpers";

export {
  BINARY_EXT_REGEX,
  BINARY_MISS_CACHE_TTL_MS,
  MAX_EXEC_OUTPUT_BYTES,
  MAX_EXEC_STDERR_BYTES,
  MAX_INLINE_ATTACHMENT_BYTES,
  MAX_STREAM_LINE_BYTES,
  MAX_TOTAL_INLINE_ATTACHMENT_BYTES,
  buildAnydocArgs,
  chooseAttachmentMode,
  ensurePrivateTempDir,
  getAnydocTempDir,
  isExecutableFile,
  parseCmdNodeScript,
  parseSqliteChanges,
  replaceFileSafely,
  restrictFilePermissions,
  sqlEscape,
};

/**
 * Shared base class for CLI-backed AI agent providers.
 *
 * Composes focused runtime helpers from `src/providers/shared/` for binary
 * lookup, child process execution, SQLite queries, document conversion, and
 * Obsidian history/tool parsing so each provider runner stays focused on its
 * CLI protocol.
 */
export abstract class BaseCliRunner {
  abstract readonly descriptor: ProviderDescriptor;
  protected plugin: RunnerHost;
  protected readonly binaryResolver = new BinaryResolver();
  protected activeProcs = new Set<ChildProcess>();

  constructor(plugin: RunnerHost) {
    this.plugin = plugin;
  }

  protected get resolvedBinaries(): Map<string, string | null> {
    return this.binaryResolver.resolvedBinaries;
  }

  protected get resolvedBinaryFailedAt(): Map<string, number> {
    return this.binaryResolver.resolvedBinaryFailedAt;
  }

  /** Terminate all currently active child processes. */
  killAll(): void {
    for (const child of [...this.activeProcs]) {
      this.killNow(child);
    }
    this.activeProcs.clear();
  }

  /** Forcibly terminate a specific child process. */
  killNow(child: ChildProcess): void {
    killProcNow(child);
  }

  /** Terminate a process with an optional watchdog to ensure exit. */
  killProc(child: ChildProcess, watch = false): void {
    killProcWithWatchdog(child, watch);
  }

  /** Register a spawned process for tracking and automatic cleanup. */
  protected trackProc(child: ChildProcess): void {
    this.activeProcs.add(child);
    child.once("close", () => this.activeProcs.delete(child));
    child.once("error", () => this.activeProcs.delete(child));
  }

  /** Spawn a CLI process with platform-safe flags and environment. */
  protected spawnBinary(
    bin: string,
    args: string[],
    cwd?: string,
    extraEnv?: NodeJS.ProcessEnv,
    stdinMode: "ignore" | "pipe" = "ignore"
  ): ChildProcess {
    const child = spawnBinaryProcess(bin, args, cwd, extraEnv, stdinMode);
    this.trackProc(child);
    return child;
  }

  protected spawnErrorMessage(e: NodeJS.ErrnoException): string {
    return formatSpawnErrorMessage(e, (text) => this.plugin.t(text));
  }

  /** Normalize both `runStream(req, cb)` and legacy `runStream(prompt, files, cb)`. */
  protected normalizeRunArgs(
    reqOrPrompt: RunRequest | string,
    fileAttachmentsOrCb?: string[] | StreamCallbacks,
    maybeCb?: StreamCallbacks
  ): { req: RunRequest; cb: StreamCallbacks } {
    if (typeof reqOrPrompt === "string") {
      return {
        req: {
          prompt: reqOrPrompt,
          fileAttachments: Array.isArray(fileAttachmentsOrCb)
            ? fileAttachmentsOrCb
            : [],
        },
        cb: maybeCb as StreamCallbacks,
      };
    }
    return {
      req: reqOrPrompt,
      cb: fileAttachmentsOrCb as StreamCallbacks,
    };
  }

  /** Shared JSONL streaming execution loop for CLI providers. */
  protected spawnJsonlStream(
    bin: string,
    args: string[],
    cwd: string | undefined,
    onLine: (line: string) => void,
    cb: StreamCallbacks
  ): RunHandle {
    const child = this.spawnBinary(bin, args, cwd);
    return attachJsonlStream(child, onLine, cb, (e) =>
      this.spawnErrorMessage(e)
    );
  }

  /** Execute a CLI binary and return stdout (bounded by timeout and byte cap). */
  protected execCli(
    bin: string,
    args: string[],
    cwd?: string,
    extraEnv?: NodeJS.ProcessEnv,
    timeoutMs = 30_000,
    maxOutputBytes = MAX_EXEC_OUTPUT_BYTES
  ): Promise<string> {
    const child = this.spawnBinary(bin, args, cwd, extraEnv);
    return collectProcessOutput(
      child,
      (e) => this.spawnErrorMessage(e),
      timeoutMs,
      maxOutputBytes
    );
  }

  /** Escape a string value for safe single-quoted SQLite literals. */
  public sqlEscape(value: string): string {
    return sqlEscape(value);
  }

  /** Execute a SQL query against a local SQLite database file via sqlite3 CLI. */
  protected execSqlite(dbPath: string, sql: string): Promise<string> {
    return this.execCli(this.resolveBinaryPath("sqlite3"), [dbPath, sql]);
  }

  /** Execute a SQL query returning JSON rows via `sqlite3 -json`. */
  protected execSqliteJson(dbPath: string, sql: string): Promise<string> {
    return this.execCli(this.resolveBinaryPath("sqlite3"), [
      "-json",
      dbPath,
      sql,
    ]);
  }

  /** Clear cached binary resolutions (e.g. after updating Binary path in Settings). */
  public invalidateBinaryCache(): void {
    this.binaryResolver.invalidate();
  }

  /** Run `<bin> --version` and return the first non-empty line. */
  protected async fetchCliVersion(bin: string, label: string): Promise<string> {
    const out = await this.execCli(bin, ["--version"]);
    const first = out.trim().split("\n")[0];
    if (!first) throw new Error(`Empty output from ${label} --version`);
    return first;
  }

  /** Check whether the CLI executable is installed and reachable on the system. */
  public isAvailable(): boolean {
    const cfg = this.plugin.getEngineConfig(this.descriptor.id);
    const binName = cfg.binary || this.descriptor.defaultBinary;
    const bin = this.resolveBinaryPath(binName);
    if (this.binaryResolver.isCachedMiss(binName)) return false;
    const hasPath = bin.includes("/") || bin.includes("\\");
    if (!hasPath) return false;
    return isExecutableFile(bin);
  }

  /** Resolve full path to a CLI executable, checking PATH and candidate folders. */
  protected resolveBinaryPath(
    bin: string,
    candidatePaths: string[] = []
  ): string {
    return this.binaryResolver.resolve(bin, candidatePaths);
  }

  /** Retrieve the absolute filesystem path of the Obsidian vault via RunnerHost. */
  getVaultPath(): string | null {
    return this.plugin.getVaultPath();
  }

  protected inlinePromptAttachments(
    prompt: string,
    fileAttachments: string[],
    cwd?: string
  ): string {
    return inlinePromptAttachmentsHelper(
      prompt,
      fileAttachments,
      this.plugin.settings.maxAttachMB,
      cwd
    );
  }

  protected listHistorySessions(
    engineId: EngineType,
    seenIds = new Set<string>(),
    legacyIdMatcher?: RegExp
  ): SessionInfo[] {
    return listHistorySessionsHelper(
      this.plugin,
      engineId,
      seenIds,
      legacyIdMatcher
    );
  }

  protected getHistorySessionTokens(
    sessionId: string
  ): { input: number; output: number } {
    return getHistorySessionTokensHelper(this.plugin, sessionId);
  }

  protected computeHistoryUsageStats(
    engineId: EngineType,
    legacyIdMatcher?: RegExp
  ): UsageStats {
    return computeHistoryUsageStatsHelper(
      this.plugin,
      engineId,
      legacyIdMatcher
    );
  }

  protected estimateModelContextLimit(
    model: string,
    defaultLimit = 128_000
  ): number {
    return estimateModelContextLimitHelper(model, defaultLimit);
  }

  protected extractCommonToolTitle(
    toolName: string,
    input: unknown,
    stateTitle?: string
  ): string {
    return extractCommonToolTitleHelper(
      this.plugin,
      toolName,
      input,
      stateTitle
    );
  }

  protected parseCommonQuestions(input: unknown): AgentQuestion[] {
    return parseCommonQuestionsHelper(input);
  }

  /** Convert a document (PDF, Word, Excel, etc.) to Markdown using anydoc. */
  async convertDocument(absPath: string, timeoutMs = 60_000): Promise<string> {
    return convertDocumentFile(
      absPath,
      {
        anydocBinary: this.plugin.settings.anydocBinary,
        anydocHostedOcr: this.plugin.settings.anydocHostedOcr,
        resolveBinary: (bin) => this.resolveBinaryPath(bin),
        spawnBinary: (bin, args) => this.spawnBinary(bin, args),
        formatSpawnError: (e) => this.spawnErrorMessage(e),
      },
      timeoutMs
    );
  }

  protected cleanupTempFiles(
    dir: string,
    maxAgeMs = 24 * 3600 * 1000
  ): Promise<void> {
    return cleanupTempFiles(dir, maxAgeMs);
  }
}
