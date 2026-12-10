import { spawn, type ChildProcess, type SpawnOptions } from "child_process";
import { createHash } from "crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  statSync,
} from "fs";
import {
  copyFile,
  chmod,
  lstat,
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
} from "fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "path";
import { homedir, tmpdir } from "os";
import { redact } from "../core/redact";
import type { ProviderDescriptor, RunnerHost } from "../core/provider";
import type {
  AgentQuestion,
  AgentQuestionOption,
  EngineType,
  RunHandle,
  RunRequest,
  SessionInfo,
  StreamCallbacks,
  UsageStats,
  UsageWindow,
} from "../core/types";

export const MAX_STREAM_LINE_BYTES = 20_000_000;
export const MAX_EXEC_OUTPUT_BYTES = 20_000_000;
export const MAX_EXEC_STDERR_BYTES = 256 * 1024;
export const BINARY_MISS_CACHE_TTL_MS = 30_000;

/**
 * Maximum size (in bytes) of a text attachment to inline directly into CLI args
 * so we never hit OS ARG_MAX / E2BIG limits. Larger files are passed by path.
 */
export const MAX_INLINE_ATTACHMENT_BYTES = 256 * 1024;

/**
 * Total budget for text attachments inlined into a single prompt. Keeping the
 * sum well below OS ARG_MAX avoids `spawn E2BIG` when many files are attached.
 */
export const MAX_TOTAL_INLINE_ATTACHMENT_BYTES = 512 * 1024;

export function chooseAttachmentMode(
  size: number,
  inlineLimit: number,
  remainingBudget: number
): "inline" | "path" {
  return size <= inlineLimit && size <= remainingBudget ? "inline" : "path";
}

/**
 * Parse the trailing `changes()` value printed by sqlite3 after an UPDATE.
 */
export function parseSqliteChanges(output: string): number {
  const lines = output.trim().split(/\r?\n/).filter(Boolean);
  const last = lines[lines.length - 1] ?? "";
  const value = parseInt(last.trim(), 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export const BINARY_EXT_REGEX = new RegExp(
  "\\.(png|jpe?g|gif|webp|bmp|svg|ico|pdf|zip|tar|gz|" +
    "7z|rar|bin|exe|dmg|iso|mp3|wav|ogg|mp4|mov|avi|mkv|wasm)$",
  "i"
);

/**
 * Build the anydoc CLI arguments. Hosted OCR uploads the document to the
 * external Firecrawl Parse service, so it must stay opt-in.
 */
export function buildAnydocArgs(
  input: string,
  output: string,
  hostedOcr: boolean
): string[] {
  const args = [input];
  if (hostedOcr) args.push("--ocr", "hosted");
  args.push("-o", output);
  return args;
}

/**
 * Extract the target JS/MJS/CJS script path from a Windows `.cmd`/`.bat` npm
 * launcher shim (supporting `%dp0%` and `%~dp0`).
 */
export function parseCmdNodeScript(
  content: string,
  shimDir: string
): string | null {
  const scriptMatch = content.match(
    /"(?:%~dp0\\?|%dp0%\\?)([^"]+\.(?:c?js|mjs))"/i
  );
  if (!scriptMatch || !scriptMatch[1]) return null;
  const parts = scriptMatch[1]
    .replace(/^[/\\]+/, "")
    .split(/[/\\]+/)
    .filter(Boolean);
  return join(shimDir, ...parts);
}

/**
 * Return the per-user temp directory path used for `anydoc` conversions.
 * Appending the POSIX UID prevents pre-creation DoS in shared `/tmp`.
 */
export function getAnydocTempDir(): string {
  const suffix =
    typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return join(tmpdir(), `vault-agents-anydoc${suffix}`);
}

/**
 * Create the conversion cache directory with owner-only permissions. The
 * directory may already exist with looser permissions from older versions.
 */
export async function ensurePrivateTempDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Unsafe temp directory path: ${dir}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`Temp directory not owned by current user: ${dir}`);
  }
  await chmod(dir, 0o700).catch(() => {});
}

/** Restrict a converted file to its owner (best effort on non-POSIX systems). */
export async function restrictFilePermissions(path: string): Promise<void> {
  await chmod(path, 0o600).catch(() => {});
}

/**
 * Atomically replace `dest` with `src`, retrying transient Windows NTFS
 * `EPERM`/`EACCES`/`EBUSY` contention and falling back to copy + unlink.
 */
export async function replaceFileSafely(
  src: string,
  dest: string
): Promise<void> {
  const retryDelaysMs = [25, 50, 100];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (e) {
      lastErr = e;
      const code = (e as NodeJS.ErrnoException)?.code;
      if (
        code !== "EPERM" &&
        code !== "EACCES" &&
        code !== "EBUSY" &&
        code !== "EXDEV"
      ) {
        throw e;
      }
      if (code === "EXDEV") break;
      if (attempt < retryDelaysMs.length) {
        await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
      }
    }
  }
  try {
    await copyFile(src, dest);
    await restrictFilePermissions(dest);
    await unlink(src).catch(() => {});
  } catch {
    throw lastErr;
  }
}

/** Check that a path points to a regular file (and is executable on POSIX). */
export function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(p, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export abstract class BaseCliRunner {
  abstract readonly descriptor: ProviderDescriptor;
  protected plugin: RunnerHost;
  protected resolvedBinaries = new Map<string, string | null>();
  protected resolvedBinaryFailedAt = new Map<string, number>();
  protected activeProcs = new Set<ChildProcess>();

  constructor(plugin: RunnerHost) {
    this.plugin = plugin;
  }

  /**
   * Terminate all currently active child processes
   */
  killAll(): void {
    for (const child of [...this.activeProcs]) {
      this.killNow(child);
    }
    this.activeProcs.clear();
  }

  /**
   * Forcibly terminate a specific child process
   */
  killNow(child: ChildProcess): void {
    if (!child || child.pid === undefined) return;
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Terminate process with optional watchdog to ensure exit
   */
  killProc(child: ChildProcess, watch = false): void {
    this.killNow(child);
    if (!watch) return;
    const deadline = Date.now() + 6000;
    const timer = setInterval(() => {
      if (
        child.exitCode !== null ||
        child.signalCode !== null ||
        Date.now() > deadline
      ) {
        clearInterval(timer);
        return;
      }
      this.killNow(child);
    }, 1000);
    if (typeof timer.unref === "function") timer.unref();
  }

  /**
   * Register a spawned process for tracking and automatic cleanup
   */
  protected trackProc(child: ChildProcess): void {
    this.activeProcs.add(child);
    child.once("close", () => this.activeProcs.delete(child));
    child.once("error", () => this.activeProcs.delete(child));
  }

  /**
   * Spawn a CLI process with proper platform flags and environment
   */
  protected spawnBinary(
    bin: string,
    args: string[],
    cwd?: string,
    extraEnv?: NodeJS.ProcessEnv,
    stdinMode: "ignore" | "pipe" = "ignore"
  ): ChildProcess {
    const isWin = process.platform === "win32";
    const env: NodeJS.ProcessEnv = Object.assign(
      {},
      process.env,
      cwd ? { PWD: cwd } : undefined,
      extraEnv
    );
    if (!isWin) {
      const home = homedir();
      const extraDirs = [
        join(home, ".local", "bin"),
        join(home, ".opencode", "bin"),
        join(home, ".gemini", "antigravity-cli", "bin"),
        join(home, ".hermes", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
      ];
      const curPath = env.PATH || "";
      const parts = curPath.split(":").filter(Boolean);
      for (const d of extraDirs) {
        if (!parts.includes(d)) parts.push(d);
      }
      env.PATH = parts.join(":");
    }
    let spawnBin = bin;
    let spawnArgs = args;
    if (isWin && /\.(cmd|bat)$/i.test(bin)) {
      const nodeShim = this.resolveCmdNodeScript(bin);
      if (nodeShim) {
        spawnBin = nodeShim.nodeBin;
        spawnArgs = [nodeShim.scriptPath, ...args];
      }
      // No shell fallback: enabling one would let prompt and attachment
      // arguments be interpreted by cmd.exe (command injection). An
      // unresolvable .cmd/.bat launcher surfaces as a spawn error instead.
    } else if (isWin && /\.(m?js|cjs)$/i.test(bin)) {
      spawnBin = this.findWindowsBinary("node.exe") ?? "node";
      spawnArgs = [bin, ...args];
    }
    const options: SpawnOptions = {
      cwd,
      shell: false,
      windowsHide: true,
      env,
      stdio: [stdinMode, "pipe", "pipe"],
    };
    const child = spawn(spawnBin, spawnArgs, options);
    this.trackProc(child);
    return child;
  }

  /**
   * Human-readable spawn failure, with a Windows hint when a `.cmd`/`.bat`
   * launcher could not be resolved without a shell.
   */
  protected spawnErrorMessage(e: NodeJS.ErrnoException): string {
    const message = redact(e.message || String(e));
    if (
      process.platform === "win32" &&
      (e.code === "EINVAL" || e.code === "ENOENT")
    ) {
      return (
        message +
        ": " +
        this.plugin.t(
          "Windows .cmd/.bat launchers cannot be run safely; use the " +
            "native .exe or install the Node CLI."
        )
      );
    }
    return message;
  }

  /**
   * Normalize both `runStream(req, cb)` and legacy
   * `runStream(prompt, files, cb)`
   */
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

  /**
   * Shared JSONL streaming execution loop for CLI providers
   */
  protected spawnJsonlStream(
    bin: string,
    args: string[],
    cwd: string | undefined,
    onLine: (line: string) => void,
    cb: StreamCallbacks
  ): RunHandle {
    const child = this.spawnBinary(bin, args, cwd);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    let buffer = "";
    let discardingOversized = false;
    child.stdout?.on("data", (chunk: string | Buffer) => {
      const chunkStr =
        typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let offset = 0;

      if (discardingOversized) {
        const nl = chunkStr.indexOf("\n");
        if (nl < 0) return;
        offset = nl + 1;
        buffer = "";
        discardingOversized = false;
      }

      while (offset < chunkStr.length) {
        const nl = chunkStr.indexOf("\n", offset);
        if (nl < 0) {
          const tail = chunkStr.slice(offset);
          if (buffer.length + tail.length > MAX_STREAM_LINE_BYTES) {
            buffer = "";
            discardingOversized = true;
            cb.onError("Stream line exceeded maximum buffer size");
          } else {
            buffer += tail;
          }
          break;
        }

        const slice = chunkStr.slice(offset, nl);
        offset = nl + 1;
        if (buffer.length + slice.length > MAX_STREAM_LINE_BYTES) {
          buffer = "";
          cb.onError("Stream line exceeded maximum buffer size");
          continue;
        }
        const line = (buffer + slice).trim();
        buffer = "";
        if (!line) continue;
        try {
          onLine(line);
        } catch (e) {
          console.error(
            "[vault-agents] error handling stream event:",
            redact(e)
          );
        }
      }
    });

    child.stdout?.on("end", () => {
      if (discardingOversized) return;
      const remaining = buffer.trim();
      if (remaining) {
        try {
          onLine(remaining);
        } catch (e) {
          console.error(
            "[vault-agents] error handling final stream event:",
            redact(e)
          );
        }
      }
    });

    child.stderr?.on("data", (chunk: string | Buffer) => {
      cb.onRaw?.(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });

    let doneCalled = false;
    const finishOnce = (code: number) => {
      if (doneCalled) return;
      doneCalled = true;
      cb.onDone(code);
    };

    child.on("error", (e: NodeJS.ErrnoException) => {
      cb.onError(this.spawnErrorMessage(e));
      finishOnce(-1);
    });
    child.on("close", (code) => {
      finishOnce(code ?? -1);
    });

    return {
      abort: () => this.killProc(child, true),
    };
  }

  /**
   * Execute a CLI binary via promise, returning standard output
   */
  protected execCli(
    bin: string,
    args: string[],
    cwd?: string,
    extraEnv?: NodeJS.ProcessEnv,
    timeoutMs = 30_000,
    maxOutputBytes = MAX_EXEC_OUTPUT_BYTES
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = this.spawnBinary(bin, args, cwd, extraEnv);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      let out = "";
      let err = "";
      let settled = false;

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return;
              settled = true;
              this.killProc(child, true);
              reject(new Error(`CLI command timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      timer?.unref?.();

      const cleanupTimer = () => {
        if (timer !== null) clearTimeout(timer);
      };

      child.stdout?.on("data", (d: string | Buffer) => {
        if (settled) return;
        const chunk = typeof d === "string" ? d : d.toString("utf8");
        if (maxOutputBytes > 0 && out.length + chunk.length > maxOutputBytes) {
          settled = true;
          cleanupTimer();
          this.killProc(child, true);
          reject(
            new Error(
              `CLI output exceeded maximum buffer size (${maxOutputBytes} bytes)`
            )
          );
          return;
        }
        out += chunk;
      });
      child.stderr?.on("data", (d: string | Buffer) => {
        if (settled || err.length >= MAX_EXEC_STDERR_BYTES) return;
        const chunk = typeof d === "string" ? d : d.toString("utf8");
        err += chunk.slice(0, MAX_EXEC_STDERR_BYTES - err.length);
      });
      child.on("error", (e: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        cleanupTimer();
        reject(new Error(this.spawnErrorMessage(e)));
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanupTimer();
        if (code === 0) resolve(out);
        else {
          reject(
            new Error(redact(err.trim() || out.trim() || `exit code ${code}`))
          );
        }
      });
    });
  }

  /**
   * Escape a string value for safe single-quoted SQLite literals.
   */
  public sqlEscape(value: string): string {
    return String(value ?? "").replace(/\0/g, "").replace(/'/g, "''");
  }

  /**
   * Execute a SQL query against a local SQLite database file via sqlite3 CLI.
   */
  protected execSqlite(dbPath: string, sql: string): Promise<string> {
    return this.execCli(this.resolveBinaryPath("sqlite3"), [dbPath, sql]);
  }

  /**
   * Execute a SQL query returning JSON rows via `sqlite3 -json`.
   */
  protected execSqliteJson(dbPath: string, sql: string): Promise<string> {
    return this.execCli(this.resolveBinaryPath("sqlite3"), [
      "-json",
      dbPath,
      sql,
    ]);
  }

  /**
   * Clear cached binary resolutions (e.g. after updating Binary path in Settings).
   */
  public invalidateBinaryCache(): void {
    this.resolvedBinaries.clear();
    this.resolvedBinaryFailedAt.clear();
  }

  /**
   * Run `<bin> --version` and return the first non-empty line.
   */
  protected async fetchCliVersion(bin: string, label: string): Promise<string> {
    const out = await this.execCli(bin, ["--version"]);
    const first = out.trim().split("\n")[0];
    if (!first) throw new Error(`Empty output from ${label} --version`);
    return first;
  }

  /**
   * Check whether the CLI executable is installed and reachable on the system
   */
  public isAvailable(): boolean {
    const cfg = this.plugin.getEngineConfig(this.descriptor.id);
    const binName = cfg.binary || this.descriptor.defaultBinary;
    const bin = this.resolveBinaryPath(binName);
    if (this.resolvedBinaries.get(binName) === null) return false;
    const hasPath = bin.includes("/") || bin.includes("\\");
    if (!hasPath) return false;
    return isExecutableFile(bin);
  }

  /**
   * Resolve full path to a CLI executable, checking PATH and candidate folders
   */
  protected resolveBinaryPath(
    bin: string,
    candidatePaths: string[] = []
  ): string {
    const cached = this.resolvedBinaries.get(bin);
    if (cached !== undefined) {
      if (cached !== null) {
        if (isExecutableFile(cached)) return cached;
        this.resolvedBinaries.delete(bin);
      } else if (candidatePaths.length === 0) {
        const failedAt = this.resolvedBinaryFailedAt.get(bin);
        if (
          failedAt !== undefined &&
          Date.now() - failedAt < BINARY_MISS_CACHE_TTL_MS
        ) {
          return bin;
        }
        this.resolvedBinaries.delete(bin);
        this.resolvedBinaryFailedAt.delete(bin);
      }
    }

    if (process.platform === "win32") {
      const winResolved = this.findWindowsBinary(bin);
      if (winResolved) {
        this.resolvedBinaries.set(bin, winResolved);
        this.resolvedBinaryFailedAt.delete(bin);
        return winResolved;
      }
    }

    const hasSeparator = bin.includes("/") || bin.includes("\\");
    if (hasSeparator && isExecutableFile(bin)) {
      this.resolvedBinaries.set(bin, bin);
      this.resolvedBinaryFailedAt.delete(bin);
      return bin;
    }

    const defaultCandidates = [
      join(homedir(), ".local", "bin", bin),
      join(homedir(), ".opencode", "bin", bin),
      join(homedir(), ".gemini", "antigravity-cli", "bin", bin),
      join(homedir(), ".hermes", "bin", bin),
      join(homedir(), ".hermes", "hermes-agent", ".hermes", "bin", bin),
      `/opt/homebrew/bin/${bin}`,
      `/usr/local/bin/${bin}`,
      `/usr/bin/${bin}`,
    ];

    const pathDirs = (process.env.PATH ?? "")
      .split(process.platform === "win32" ? ";" : ":")
      .filter(Boolean)
      .map((dir) => join(dir, bin));

    const allCandidates = [...candidatePaths, ...defaultCandidates, ...pathDirs];
    for (const p of allCandidates) {
      if (isExecutableFile(p)) {
        this.resolvedBinaries.set(bin, p);
        this.resolvedBinaryFailedAt.delete(bin);
        return p;
      }
    }

    if (candidatePaths.length === 0) {
      this.resolvedBinaries.set(bin, null);
      this.resolvedBinaryFailedAt.set(bin, Date.now());
    }
    return bin;
  }

  private findWindowsBinary(bin: string): string | null {
    const lower = bin.toLowerCase();
    const hasPath = bin.includes("\\") || bin.includes("/");
    if (lower.endsWith(".exe")) {
      if (existsSync(bin)) return bin;
      if (!hasPath) {
        const dirs = (process.env.PATH ?? "").split(";").filter(Boolean);
        for (const dir of dirs) {
          const exePath = join(dir, bin);
          if (existsSync(exePath)) return exePath;
        }
      }
      return null;
    }
    if (hasPath) {
      if (/\.(m?js|cjs)$/i.test(bin) && existsSync(bin)) {
        return bin;
      }
      if (/\.(cmd|bat)$/i.test(bin)) {
        const resolvedExe = this.resolveCmdShim(bin);
        if (resolvedExe) return resolvedExe;
        if (this.resolveCmdNodeScript(bin)) return bin;
      }
      const dir = dirname(bin);
      const exe = join(
        dir,
        basename(bin).replace(/\.(cmd|bat|ps1)$/i, "") + ".exe"
      );
      return existsSync(exe) ? exe : null;
    }
    const dirs = (process.env.PATH ?? "").split(";").filter(Boolean);
    for (const dir of dirs) {
      const exePath = join(dir, bin + ".exe");
      if (existsSync(exePath)) return exePath;
      for (const ext of [".cmd", ".bat"]) {
        const shimPath = join(dir, bin + ext);
        if (existsSync(shimPath)) {
          const resolvedExe = this.resolveCmdShim(shimPath);
          if (resolvedExe) return resolvedExe;
          if (this.resolveCmdNodeScript(shimPath)) return shimPath;
        }
      }
    }
    return null;
  }

  private resolveCmdShim(shimPath: string): string | null {
    try {
      const content = readFileSync(shimPath, "utf8");
      const dir = dirname(shimPath);
      const m = content.match(/"([^"]+\.exe)"/i);
      if (m) {
        const target = m[1].replace(/%dp0%/gi, dir).replace(/%base%/gi, dir);
        if (existsSync(target)) return target;
      }
    } catch {
      // ignore
    }
    return null;
  }

  private resolveCmdNodeScript(
    shimPath: string
  ): { nodeBin: string; scriptPath: string } | null {
    try {
      if (!existsSync(shimPath)) return null;
      const content = readFileSync(shimPath, "utf8");
      const dir = dirname(shimPath);
      const scriptPath = parseCmdNodeScript(content, dir);
      if (scriptPath && existsSync(scriptPath)) {
        const localNode = join(dir, "node.exe");
        return {
          nodeBin: existsSync(localNode) ? localNode : "node",
          scriptPath,
        };
      }
    } catch {
      // ignore
    }
    return null;
  }

  /**
   * Retrieve the absolute filesystem path of the Obsidian vault via RunnerHost
   */
  getVaultPath(): string | null {
    return this.plugin.getVaultPath();
  }

  /**
   * Inline small text attachments into the prompt and pass larger/binary files
   * by path. Used by CLI providers without a dedicated `--file` flag.
   */
  protected inlinePromptAttachments(
    prompt: string,
    fileAttachments: string[],
    cwd?: string
  ): string {
    const s = this.plugin.settings;
    const blocks: string[] = [];
    let inlineBudget = MAX_TOTAL_INLINE_ATTACHMENT_BYTES;
    const maxInlineBytes = Math.min(
      MAX_INLINE_ATTACHMENT_BYTES,
      Math.max(1, s.maxAttachMB || 20) * 1024 * 1024
    );

    for (const p of fileAttachments) {
      const fullPath = !isAbsolute(p) && cwd ? join(cwd, p) : p;
      if (BINARY_EXT_REGEX.test(fullPath)) {
        blocks.push(`[ATTACHMENT PATH: ${fullPath}]`);
        continue;
      }
      try {
        const st = statSync(fullPath);
        if (
          chooseAttachmentMode(st.size, maxInlineBytes, inlineBudget) === "path"
        ) {
          blocks.push(`[ATTACHMENT PATH: ${fullPath}]`);
          continue;
        }
        const content = readFileSync(fullPath, "utf-8");
        inlineBudget -= st.size;
        const filename = basename(fullPath);
        blocks.push(`[ATTACHMENT: ${filename}]\n${content}`);
      } catch {
        blocks.push(`[ATTACHMENT PATH: ${fullPath}]`);
      }
    }
    if (blocks.length === 0) return prompt;
    return blocks.join("\n\n---\n\n") + "\n\n---\n\n" + prompt;
  }

  /**
   * List sessions saved in Obsidian histories for a given engine.
   */
  protected listHistorySessions(
    engineId: EngineType,
    seenIds = new Set<string>(),
    legacyIdMatcher?: RegExp
  ): SessionInfo[] {
    const sessions: SessionInfo[] = [];
    const histories = this.plugin.histories ?? {};
    const sessionEngines = this.plugin.settings.sessionEngines ?? {};

    for (const [id, msgs] of Object.entries(histories)) {
      if (seenIds.has(id)) continue;
      const matchesEngine =
        sessionEngines[id] === engineId ||
        (!sessionEngines[id] && Boolean(legacyIdMatcher?.test(id)));
      if (matchesEngine) {
        const firstUser = msgs.find((m) => m.role === "user" && m.text.trim());
        const rawTitle = firstUser?.text
          ? firstUser.text.trim().replace(/\s+/g, " ")
          : id;
        const title =
          rawTitle.length > 44 ? rawTitle.slice(0, 41) + "…" : rawTitle;
        const lastTs = msgs[msgs.length - 1]?.timestamp ?? Date.now();
        sessions.push({
          id,
          title,
          updated: lastTs,
          engine: engineId,
        });
        seenIds.add(id);
      }
    }
    return sessions;
  }

  /**
   * Read the last turn's token usage from saved Obsidian history.
   */
  protected getHistorySessionTokens(
    sessionId: string
  ): { input: number; output: number } {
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
    return { input: 0, output: 0 };
  }

  /**
   * Compute 5h / week / month usage statistics from saved Obsidian histories.
   */
  protected computeHistoryUsageStats(
    engineId: EngineType,
    legacyIdMatcher?: RegExp
  ): UsageStats {
    const now = Date.now();
    const h5Cutoff = now - 5 * 3600 * 1000;
    const weekCutoff = now - 7 * 24 * 3600 * 1000;
    const monthCutoff = now - 30 * 24 * 3600 * 1000;

    const h5: UsageWindow = { input: 0, output: 0, cost: 0 };
    const week: UsageWindow = { input: 0, output: 0, cost: 0 };
    const month: UsageWindow = { input: 0, output: 0, cost: 0 };

    const histories = this.plugin.histories ?? {};
    const sessionEngines = this.plugin.settings.sessionEngines ?? {};
    for (const [id, msgs] of Object.entries(histories)) {
      const matchesEngine =
        sessionEngines[id] === engineId ||
        (!sessionEngines[id] && Boolean(legacyIdMatcher?.test(id)));
      if (!matchesEngine) continue;

      for (const msg of msgs) {
        if (msg.role === "assistant" && msg.tokens) {
          const inp = msg.tokens.input ?? 0;
          const out = msg.tokens.output ?? 0;
          const cost = msg.cost ?? 0;
          const ts = msg.timestamp;
          const hasTs = typeof ts === "number" && Number.isFinite(ts) && ts > 0;
          if (!hasTs || ts >= monthCutoff) {
            month.input += inp;
            month.output += out;
            month.cost += cost;
          }
          if (hasTs && ts >= weekCutoff) {
            week.input += inp;
            week.output += out;
            week.cost += cost;
          }
          if (hasTs && ts >= h5Cutoff) {
            h5.input += inp;
            h5.output += out;
            h5.cost += cost;
          }
        }
      }
    }
    return { h5, week, month };
  }

  /**
   * Estimate model context window limit from well-known model family names.
   */
  protected estimateModelContextLimit(
    model: string,
    defaultLimit = 128_000
  ): number {
    const m = (model || "").toLowerCase();
    if (
      m.includes("deepseek-v4") ||
      m.includes("deepseek-flash") ||
      m.includes("deepseek-chat") ||
      m.includes("deepseek-reasoner")
    ) {
      return 1_000_000;
    }
    if (m.includes("gemini")) return 1_048_576; // 1M tokens
    if (
      m.includes("claude-fable") ||
      m.includes("claude-opus-5") ||
      m.includes("claude-sonnet-5") ||
      m.includes("claude-opus-4-8") ||
      m.includes("claude-opus-4.8") ||
      m.includes("claude-opus-4-6") ||
      m.includes("claude-opus-4.6") ||
      m.includes("claude-sonnet-4-6") ||
      m.includes("claude-sonnet-4.6") ||
      m.includes("claude-haiku-5")
    ) {
      return 1_000_000;
    }
    if (m.includes("claude")) return 200_000; // 200K tokens
    if (
      m.includes("gpt-6") ||
      m.includes("gpt-5.6") ||
      m.includes("gpt-5.5") ||
      (m.includes("gpt-5.4") && !m.includes("mini") && !m.includes("nano"))
    ) {
      return 1_050_000;
    }
    if (m.includes("gpt-5")) return 256_000;
    if (m.includes("gpt-4.1")) return 1_047_576;
    if (m.includes("gpt-4")) {
      return 200_000;
    }
    if (
      m.includes("glm-5.3") ||
      (m.includes("glm-5.2") && !m.includes(":free")) ||
      m.includes("kimi-k3") ||
      m.includes("mimo-v2.5") ||
      m.includes("mimo-v2.6") ||
      m.includes("minimax-m3") ||
      m.includes("qwen3.6") ||
      m.includes("qwen3.7") ||
      m.includes("qwen3.8") ||
      m.includes("muse-spark") ||
      m.includes("hy4") ||
      m.includes("beam") ||
      m.includes("longcat") ||
      m.includes("step-5")
    ) {
      return 1_000_000;
    }
    if (m.includes("grok-4.7") || m.includes("grok-4.6") || m.includes("grok-4.5")) {
      return 500_000;
    }
    if (m.includes("hermes") || m.includes("deepseek")) return 128_000;
    return defaultLimit;
  }

  /**
   * Extract a human-friendly target title from arbitrary tool parameters.
   */
  protected extractCommonToolTitle(
    toolName: string,
    input: unknown,
    stateTitle?: string
  ): string {
    const inp =
      input && typeof input === "object"
        ? (input as Record<string, unknown>)
        : null;
    if (inp) {
      if (typeof inp.toolSummary === "string" && inp.toolSummary.trim()) {
        return inp.toolSummary.trim();
      }
      for (const key of [
        "filePath",
        "file_path",
        "TargetFile",
        "AbsolutePath",
        "Path",
        "path",
      ]) {
        const val = inp[key];
        if (typeof val === "string" && val.trim()) {
          return basename(val.trim()) || val.trim();
        }
      }
      if (typeof inp.DirectoryPath === "string" && inp.DirectoryPath.trim()) {
        const dp = inp.DirectoryPath.trim();
        return basename(dp) || dp;
      }
      if (
        typeof inp.SearchDirectory === "string" &&
        inp.SearchDirectory.trim()
      ) {
        const dirName = basename(inp.SearchDirectory.trim());
        const q = typeof inp.Query === "string" ? inp.Query.trim() : "";
        return q ? `"${q}" in ${dirName}` : dirName;
      }
      if (typeof inp.Query === "string" && inp.Query.trim()) {
        return `"${inp.Query.trim()}"`;
      }
      for (const key of [
        "description",
        "command",
        "CommandLine",
        "cmd",
        "pattern",
        "Pattern",
        "url",
        "query",
        "Role",
        "toolAction",
      ]) {
        const val = inp[key];
        if (typeof val === "string" && val.trim()) {
          return val.trim();
        }
      }
      if (Array.isArray(inp.todos) && inp.todos.length > 0) {
        const doneCount = inp.todos.filter(
          (t) =>
            t &&
            typeof t === "object" &&
            (t as { status?: string }).status === "completed"
        ).length;
        const tasksWord = this.plugin.t("tasks");
        const doneWord = this.plugin.t("done");
        return `${inp.todos.length} ${tasksWord} (${doneCount} ${doneWord})`;
      }
    }
    if (
      stateTitle &&
      stateTitle.trim() &&
      stateTitle.trim().toLowerCase() !== toolName.toLowerCase()
    ) {
      return stateTitle.trim();
    }
    return toolName;
  }

  /**
   * Parse interactive agent questions from tool parameters across providers.
   */
  protected parseCommonQuestions(input: unknown): AgentQuestion[] {
    if (!input || typeof input !== "object") return [];
    const params = input as Record<string, unknown>;
    let rawQuestions: unknown = params.questions;
    if (typeof rawQuestions === "string") {
      try {
        rawQuestions = JSON.parse(rawQuestions);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(rawQuestions)) return [];

    const result: AgentQuestion[] = [];
    for (const item of rawQuestions) {
      if (!item || typeof item !== "object") continue;
      const qObj = item as Record<string, unknown>;
      const question =
        typeof qObj.question === "string" ? qObj.question.trim() : "";
      if (!question) continue;
      const header =
        typeof qObj.header === "string" ? qObj.header.trim() : undefined;
      const multiple = Boolean(qObj.is_multi_select ?? qObj.multiple);
      const rawOpts = Array.isArray(qObj.options) ? qObj.options : [];
      const options: AgentQuestionOption[] = [];
      for (const opt of rawOpts) {
        if (typeof opt === "string" && opt.trim()) {
          options.push({ label: opt.trim() });
        } else if (opt && typeof opt === "object") {
          const o = opt as Record<string, unknown>;
          const label = typeof o.label === "string" ? o.label.trim() : "";
          if (label) {
            const desc =
              typeof o.description === "string"
                ? o.description.trim()
                : undefined;
            options.push({ label, description: desc });
          }
        }
      }
      result.push({ header, question, options, multiple });
    }
    return result;
  }

  /**
   * Convert a document (PDF, Word, Excel, etc.) to Markdown using anydoc
   */
  async convertDocument(absPath: string, timeoutMs = 60_000): Promise<string> {
    const hostedOcr = this.plugin.settings.anydocHostedOcr;
    const hash = createHash("sha256")
      .update(`${absPath}\0ocr=${hostedOcr ? 1 : 0}`)
      .digest("hex")
      .slice(0, 16);
    const dir = getAnydocTempDir();
    await ensurePrivateTempDir(dir);
    await this.cleanupTempFiles(dir);
    const outPath = join(dir, hash + ".md");

    try {
      const [src, out] = await Promise.all([stat(absPath), stat(outPath)]);
      if (out.mtimeMs >= src.mtimeMs) {
        await restrictFilePermissions(outPath);
        return outPath;
      }
    } catch {
      // Not yet cached
    }

    const ext = extname(absPath) || ".pdf";
    const uniqueTag =
      `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const cleanInput = join(dir, `in-${hash}-${uniqueTag}${ext}`);
    const tempOut = join(dir, `out-${hash}-${uniqueTag}.md`);
    await copyFile(absPath, cleanInput);
    await restrictFilePermissions(cleanInput);

    const bin = this.resolveBinaryPath(
      this.plugin.settings.anydocBinary || "anydoc"
    );
    let committed = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const child = this.spawnBinary(
          bin,
          buildAnydocArgs(
            cleanInput,
            tempOut,
            this.plugin.settings.anydocHostedOcr
          )
        );
        child.stderr?.setEncoding("utf8");
        let err = "";
        let settled = false;
        const maxErrBytes = 64 * 1024;

        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                if (settled) return;
                settled = true;
                this.killProc(child, true);
                reject(new Error(`anydoc timed out after ${timeoutMs}ms`));
              }, timeoutMs)
            : null;
        timer?.unref?.();

        const cleanupTimer = () => {
          if (timer !== null) clearTimeout(timer);
        };

        child.stderr?.on("data", (d: string | Buffer) => {
          if (settled || err.length >= maxErrBytes) return;
          const chunk = typeof d === "string" ? d : d.toString("utf8");
          err += chunk.slice(0, maxErrBytes - err.length);
        });
        child.on("error", (e: NodeJS.ErrnoException) => {
          if (settled) return;
          settled = true;
          cleanupTimer();
          reject(new Error(this.spawnErrorMessage(e)));
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          cleanupTimer();
          if (code === 0) resolve();
          else {
            const detail = redact(err.trim().slice(0, 200));
            reject(new Error(`anydoc exited with code ${code}: ${detail}`));
          }
        });
      });

      await restrictFilePermissions(tempOut);
      await replaceFileSafely(tempOut, outPath);
      committed = true;
    } finally {
      await unlink(cleanInput).catch(() => {});
      if (!committed) {
        await unlink(tempOut).catch(() => {});
      }
    }

    return outPath;
  }

  /**
   * Delete stale temporary files older than maxAgeMs (default 24h)
   */
  protected async cleanupTempFiles(
    dir: string,
    maxAgeMs = 24 * 3600 * 1000
  ): Promise<void> {
    try {
      const files = await readdir(dir);
      const now = Date.now();
      for (const f of files) {
        try {
          const p = join(dir, f);
          const st = await lstat(p);
          if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
            await unlink(p);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
}
