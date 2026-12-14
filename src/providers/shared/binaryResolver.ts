import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  statSync,
} from "fs";
import { basename, dirname, join } from "path";
import { homedir } from "os";

export const BINARY_MISS_CACHE_TTL_MS = 30_000;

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

export function resolveCmdShim(shimPath: string): string | null {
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

export function resolveCmdNodeScript(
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

export function findWindowsBinary(bin: string): string | null {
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
      const resolvedExe = resolveCmdShim(bin);
      if (resolvedExe) return resolvedExe;
      if (resolveCmdNodeScript(bin)) return bin;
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
        const resolvedExe = resolveCmdShim(shimPath);
        if (resolvedExe) return resolvedExe;
        if (resolveCmdNodeScript(shimPath)) return shimPath;
      }
    }
  }
  return null;
}

/**
 * Resolves CLI executable paths across PATH and common install folders,
 * caching both positive resolutions and negative misses with a TTL.
 */
export class BinaryResolver {
  readonly resolvedBinaries = new Map<string, string | null>();
  readonly resolvedBinaryFailedAt = new Map<string, number>();

  invalidate(): void {
    this.resolvedBinaries.clear();
    this.resolvedBinaryFailedAt.clear();
  }

  isCachedMiss(bin: string): boolean {
    return this.resolvedBinaries.get(bin) === null;
  }

  resolve(bin: string, candidatePaths: string[] = []): string {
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
      const winResolved = findWindowsBinary(bin);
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
      join(homedir(), ".codex", "bin", bin),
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
}
