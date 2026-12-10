import type { ChildProcess } from "child_process";
import { createHash } from "crypto";
import { readFileSync, statSync } from "fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
} from "fs/promises";
import { basename, extname, isAbsolute, join } from "path";
import { tmpdir } from "os";
import { redact } from "../../core/redact";
import { killProcWithWatchdog } from "./processExec";

/**
 * Maximum size (in bytes) of a text attachment to inline directly into CLI args
 * so we never hit OS ARG_MAX / E2BIG limits. Larger files are passed by path.
 */
export const MAX_INLINE_ATTACHMENT_BYTES = 256 * 1024;

/**
 * Maximum aggregate size (in bytes) of all text attachments inlined into a
 * single prompt invocation.
 */
export const MAX_TOTAL_INLINE_ATTACHMENT_BYTES = 512 * 1024;

export function chooseAttachmentMode(
  fileSize: number,
  maxFileBytes: number,
  remainingBudget: number
): "inline" | "path" {
  if (fileSize < 0 || fileSize > maxFileBytes || fileSize > remainingBudget) {
    return "path";
  }
  return "inline";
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
 * Return the per-user private temporary directory for anydoc conversions.
 */
export function getAnydocTempDir(): string {
  const uid =
    typeof process.getuid === "function" ? String(process.getuid()) : "";
  const suffix = uid ? `-${uid}` : "";
  return join(tmpdir(), `vault-agents-anydoc${suffix}`);
}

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

export async function restrictFilePermissions(path: string): Promise<void> {
  await chmod(path, 0o600).catch(() => {});
}

/**
 * Atomically replace `dest` with `src`, with retry and copy+unlink fallback for
 * Windows NTFS where concurrent readers/writers can briefly trigger EPERM/EBUSY.
 */
export async function replaceFileSafely(
  src: string,
  dest: string
): Promise<void> {
  const retryDelaysMs = [15, 45, 100];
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

/**
 * Delete stale temporary files older than maxAgeMs (default 24h).
 */
export async function cleanupTempFiles(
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

/**
 * Inline small text attachments into the prompt and pass larger/binary files
 * by path. Used by CLI providers without a dedicated `--file` flag.
 */
export function inlinePromptAttachmentsHelper(
  prompt: string,
  fileAttachments: string[],
  maxAttachMB: number,
  cwd?: string
): string {
  const blocks: string[] = [];
  let inlineBudget = MAX_TOTAL_INLINE_ATTACHMENT_BYTES;
  const maxInlineBytes = Math.min(
    MAX_INLINE_ATTACHMENT_BYTES,
    Math.max(1, maxAttachMB || 20) * 1024 * 1024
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

export interface DocumentConversionHost {
  anydocBinary: string;
  anydocHostedOcr: boolean;
  resolveBinary(bin: string): string;
  spawnBinary(bin: string, args: string[]): ChildProcess;
  formatSpawnError(e: NodeJS.ErrnoException): string;
}

/**
 * Convert a document (PDF, Word, Excel, etc.) to Markdown using anydoc,
 * caching the converted result in a private per-user temp directory.
 */
export async function convertDocumentFile(
  absPath: string,
  host: DocumentConversionHost,
  timeoutMs = 60_000
): Promise<string> {
  const hostedOcr = host.anydocHostedOcr;
  const hash = createHash("sha256")
    .update(`${absPath}\0ocr=${hostedOcr ? 1 : 0}`)
    .digest("hex")
    .slice(0, 16);
  const dir = getAnydocTempDir();
  await ensurePrivateTempDir(dir);
  await cleanupTempFiles(dir);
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

  const bin = host.resolveBinary(host.anydocBinary || "anydoc");
  let committed = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = host.spawnBinary(
        bin,
        buildAnydocArgs(cleanInput, tempOut, hostedOcr)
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
              killProcWithWatchdog(child, true);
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
        reject(new Error(host.formatSpawnError(e)));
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
