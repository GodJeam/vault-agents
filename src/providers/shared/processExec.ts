import { spawn, type ChildProcess, type SpawnOptions } from "child_process";
import { join } from "path";
import { homedir } from "os";
import { redact } from "../../core/redact";
import type { RunHandle, StreamCallbacks } from "../../core/types";
import type { TranslatableText } from "../../i18n";
import { findWindowsBinary, resolveCmdNodeScript } from "./binaryResolver";

export const MAX_STREAM_LINE_BYTES = 20_000_000;
export const MAX_EXEC_OUTPUT_BYTES = 20_000_000;
export const MAX_EXEC_STDERR_BYTES = 256 * 1024;

/**
 * Forcibly terminate a child process (including its process tree on Windows).
 */
export function killProcNow(child: ChildProcess): void {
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
 * Terminate a child process with an optional watchdog retry loop.
 */
export function killProcWithWatchdog(
  child: ChildProcess,
  watch = false
): void {
  killProcNow(child);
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
    killProcNow(child);
  }, 1000);
  if (typeof timer.unref === "function") timer.unref();
}

/**
 * Build spawn environment with common user CLI folders appended on POSIX.
 */
export function buildSpawnEnv(
  cwd?: string,
  extraEnv?: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.assign(
    {},
    process.env,
    cwd ? { PWD: cwd } : undefined,
    extraEnv
  );
  if (process.platform !== "win32") {
    const home = homedir();
    const extraDirs = [
      join(home, ".local", "bin"),
      join(home, ".opencode", "bin"),
      join(home, ".gemini", "antigravity-cli", "bin"),
      join(home, ".codex", "bin"),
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
  return env;
}

/**
 * Spawn a CLI binary directly without enabling a shell (`shell: false`),
 * resolving Windows npm `.cmd`/`.bat` shims safely to Node.js scripts.
 */
export function spawnBinaryProcess(
  bin: string,
  args: string[],
  cwd?: string,
  extraEnv?: NodeJS.ProcessEnv,
  stdinMode: "ignore" | "pipe" = "ignore"
): ChildProcess {
  const isWin = process.platform === "win32";
  const env = buildSpawnEnv(cwd, extraEnv);
  let spawnBin = bin;
  let spawnArgs = args;
  if (isWin && /\.(cmd|bat)$/i.test(bin)) {
    const nodeShim = resolveCmdNodeScript(bin);
    if (nodeShim) {
      spawnBin = nodeShim.nodeBin;
      spawnArgs = [nodeShim.scriptPath, ...args];
    }
    // No shell fallback: enabling one would let prompt and attachment
    // arguments be interpreted by cmd.exe (command injection). An
    // unresolvable .cmd/.bat launcher surfaces as a spawn error instead.
  } else if (isWin && /\.(m?js|cjs)$/i.test(bin)) {
    spawnBin = findWindowsBinary("node.exe") ?? "node";
    spawnArgs = [bin, ...args];
  }
  const options: SpawnOptions = {
    cwd,
    shell: false,
    windowsHide: true,
    env,
    stdio: [stdinMode, "pipe", "pipe"],
  };
  return spawn(spawnBin, spawnArgs, options);
}

/**
 * Human-readable spawn failure, with a Windows hint when a `.cmd`/`.bat`
 * launcher could not be resolved without a shell.
 */
export function formatSpawnErrorMessage(
  e: NodeJS.ErrnoException,
  t: (text: TranslatableText) => string
): string {
  const message = redact(e.message || String(e));
  if (
    process.platform === "win32" &&
    (e.code === "EINVAL" || e.code === "ENOENT")
  ) {
    return (
      message +
      ": " +
      t(
        "Windows .cmd/.bat launchers cannot be run safely; use the " +
          "native .exe or install the Node CLI."
      )
    );
  }
  return message;
}

/**
 * Shared JSONL streaming execution loop for CLI providers.
 */
export function attachJsonlStream(
  child: ChildProcess,
  onLine: (line: string) => void,
  cb: StreamCallbacks,
  formatError: (e: NodeJS.ErrnoException) => string
): RunHandle {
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
    cb.onError(formatError(e));
    finishOnce(-1);
  });
  child.on("close", (code) => {
    finishOnce(code ?? -1);
  });

  return {
    abort: () => killProcWithWatchdog(child, true),
  };
}

/**
 * Collect stdout from a spawned child process with timeout and byte caps.
 */
export function collectProcessOutput(
  child: ChildProcess,
  formatError: (e: NodeJS.ErrnoException) => string,
  timeoutMs = 30_000,
  maxOutputBytes = MAX_EXEC_OUTPUT_BYTES
): Promise<string> {
  return new Promise((resolve, reject) => {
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
            killProcWithWatchdog(child, true);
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
        killProcWithWatchdog(child, true);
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
      reject(new Error(formatError(e)));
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
