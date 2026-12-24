import type { ChildProcess } from "child_process";
import { existsSync } from "fs";
import { basename, extname } from "path";
import type {
  AgentQuestion,
  PermissionRequest,
  PermissionRequestOption,
  RunHandle,
  StreamCallbacks,
} from "../../core/types";
import { redact } from "../../core/redact";
import { MAX_STREAM_LINE_BYTES } from "../base";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface CodexAppServerRunOptions {
  child: ChildProcess;
  cwd: string;
  promptText: string;
  imageFiles?: string[];
  resumeSessionId?: string;
  modelId?: string;
  effort?: string;
  sandbox?: string;
  autoApprove: boolean;
  t: (text: string) => string;
  parseQuestions: (input: unknown) => AgentQuestion[];
  killChild: (child: ChildProcess, watch?: boolean) => void;
  spawnErrorMessage: (err: NodeJS.ErrnoException) => string;
  onUnsupportedAppServer?: () => RunHandle;
}

function buildTurnInput(
  promptText: string,
  imageFiles: string[] = []
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (const filePath of imageFiles) {
    if (!IMAGE_EXTS.has(extname(filePath).toLowerCase())) continue;
    try {
      if (existsSync(filePath)) {
        input.push({ type: "localImage", path: filePath });
      }
    } catch {
      // Ignore unreadable image path
    }
  }
  input.push({ type: "text", text: promptText, text_elements: [] });
  return input;
}

function summarizeFileChanges(changes: unknown): string {
  if (!Array.isArray(changes) || changes.length === 0) return "fileChange";
  const names: string[] = [];
  for (const ch of changes) {
    if (ch && typeof ch === "object") {
      const p = (ch as { path?: unknown }).path;
      if (typeof p === "string" && p.trim()) {
        names.push(basename(p.trim()) || p.trim());
      }
    }
  }
  if (names.length === 0) return "fileChange";
  return names.length <= 3
    ? names.join(", ")
    : `${names.slice(0, 3).join(", ")} (+${names.length - 3})`;
}

function mapCodexStepState(
  status: unknown,
  isCompleted: boolean
): "running" | "completed" | "error" {
  const s = String(status || "").toLowerCase();
  if (s === "failed" || s === "declined" || s === "error") return "error";
  if (s === "completed" || s === "succeeded" || isCompleted) return "completed";
  return "running";
}

/**
 * Drive a single turn over Codex's JSON-RPC stdio server (`codex app-server --stdio`),
 * supporting live text/reasoning deltas, tool call steps, live context usage updates,
 * thread resume, and interactive command/file-change permission approvals.
 */
export function runCodexAppServerTurn(
  opts: CodexAppServerRunOptions,
  cb: StreamCallbacks
): RunHandle {
  const { child } = opts;
  child.stdin?.on("error", () => {});
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");

  let nextReqId = 1;
  let initialized = false;
  let aborted = false;
  let doneCalled = false;
  let turnCompleted = false;
  let fallbackHandle: RunHandle | null = null;

  let threadId = "";
  let turnId = "";
  let threadReqId = -1;
  let turnReqId = -1;

  let accumulatedText = "";
  let accumulatedReasoning = "";
  let hadToolSinceText = false;
  const streamedTextItems = new Set<string>();
  const streamedReasoningItems = new Set<string>();
  const lastUsage = {
    input: 0,
    output: 0,
    reasoning: 0,
    total: 0,
  };
  let finishEmitted = false;
  const pendingApprovals = new Map<
    string | number,
    (decision: string | null) => void
  >();
  let shutdownTimer: ReturnType<typeof setTimeout> | null = null;

  const finishOnce = (code: number) => {
    if (doneCalled) return;
    doneCalled = true;
    cb.onDone(code);
  };

  const writeMsg = (payload: Record<string, unknown>): boolean => {
    if (aborted || child.killed || !child.stdin || child.stdin.destroyed) {
      return false;
    }
    try {
      child.stdin.write(JSON.stringify(payload) + "\n");
      return true;
    } catch {
      return false;
    }
  };

  const sendRequest = (
    method: string,
    params: Record<string, unknown>
  ): number => {
    const id = nextReqId++;
    writeMsg({ jsonrpc: "2.0", id, method, params });
    return id;
  };

  const stopChildGracefully = () => {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    if (shutdownTimer !== null) clearTimeout(shutdownTimer);
    shutdownTimer = setTimeout(() => {
      shutdownTimer = null;
      if (child.exitCode === null && child.signalCode === null) {
        opts.killChild(child, true);
      }
    }, 300);
    if (typeof shutdownTimer.unref === "function") shutdownTimer.unref();
  };

  const emitFinishIfNeeded = () => {
    if (finishEmitted) return;
    if (lastUsage.total > 0 || lastUsage.input > 0 || lastUsage.output > 0) {
      finishEmitted = true;
      cb.onFinish({
        tokens: {
          total: lastUsage.total || lastUsage.input + lastUsage.output,
          input: lastUsage.input,
          output: lastUsage.output,
          reasoning: lastUsage.reasoning,
        },
        cost: 0,
      });
    }
  };

  const handleThreadItem = (
    item: Record<string, unknown>,
    isCompleted: boolean
  ) => {
    const type = String(item.type || "");
    const itemId = String(item.id || `codex-item-${Date.now()}`);

    if (type === "userMessage" || type === "hookPrompt") return;

    if (type === "agentMessage") {
      if (isCompleted && !streamedTextItems.has(itemId)) {
        const text = typeof item.text === "string" ? item.text : "";
        if (text) {
          if (
            hadToolSinceText &&
            accumulatedText &&
            !accumulatedText.endsWith("\n") &&
            !text.startsWith("\n")
          ) {
            accumulatedText += "\n\n";
          }
          hadToolSinceText = false;
          accumulatedText += text;
          cb.onText(accumulatedText, itemId);
        }
      }
      return;
    }

    if (type === "reasoning") {
      if (isCompleted && !streamedReasoningItems.has(itemId)) {
        const parts: string[] = [];
        if (Array.isArray(item.summary)) {
          for (const s of item.summary) {
            if (typeof s === "string" && s.trim()) parts.push(s.trim());
          }
        }
        if (Array.isArray(item.content)) {
          for (const c of item.content) {
            if (typeof c === "string" && c.trim()) parts.push(c.trim());
          }
        }
        const joined = parts.join("\n").trim();
        if (joined) {
          accumulatedReasoning = accumulatedReasoning
            ? `${accumulatedReasoning}\n\n${joined}`
            : joined;
          cb.onReasoning(accumulatedReasoning, itemId);
        }
      }
      return;
    }

    const state = mapCodexStepState(item.status, isCompleted);
    if (accumulatedText) hadToolSinceText = true;

    if (type === "commandExecution") {
      const cmd = typeof item.command === "string" ? item.command.trim() : "";
      cb.onStep({
        id: itemId,
        tool: "run_command",
        title: cmd || "run_command",
        state,
        input: {
          ...(cmd ? { command: cmd } : {}),
          ...(typeof item.cwd === "string" && item.cwd ? { cwd: item.cwd } : {}),
        },
        output:
          typeof item.aggregatedOutput === "string"
            ? item.aggregatedOutput
            : undefined,
      });
      return;
    }

    if (type === "fileChange") {
      const title = summarizeFileChanges(item.changes);
      cb.onStep({
        id: itemId,
        tool: "edit_file",
        title,
        state,
        input: item.changes,
      });
      return;
    }

    if (type === "mcpToolCall") {
      const server = typeof item.server === "string" ? item.server : "";
      const tool = typeof item.tool === "string" ? item.tool : "mcp";
      cb.onStep({
        id: itemId,
        tool,
        title: server ? `${server}:${tool}` : tool,
        state,
        input: item.arguments,
        output: item.result ?? item.error,
      });
      return;
    }

    if (type === "dynamicToolCall") {
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      cb.onStep({
        id: itemId,
        tool,
        title: tool,
        state,
        input: item.arguments,
        output: item.contentItems,
      });
      return;
    }

    if (type === "webSearch") {
      const query = typeof item.query === "string" ? item.query.trim() : "";
      cb.onStep({
        id: itemId,
        tool: "web_search",
        title: query || "web_search",
        state,
        input: query ? { query } : undefined,
      });
      return;
    }

    if (type === "collabAgentToolCall" || type === "subAgentActivity") {
      const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
      const tool = typeof item.tool === "string" ? item.tool : "subagent";
      cb.onStep({
        id: itemId,
        tool,
        title: prompt || tool,
        state,
      });
      return;
    }

    if (type === "imageView" || type === "imageGeneration") {
      const p = typeof item.path === "string" ? item.path.trim() : "";
      cb.onStep({
        id: itemId,
        tool: type,
        title: p ? basename(p) || p : type,
        state,
      });
    }
  };

  const handleApprovalRequest = (
    msgId: string | number,
    method: string,
    params: Record<string, unknown>
  ) => {
    const isLegacy =
      method === "execCommandApproval" || method === "applyPatchApproval";
    const sendDecision = (decision: string) => {
      if (aborted) return;
      if (isLegacy) {
        const mapped =
          decision === "accept"
            ? "approved"
            : decision === "acceptForSession"
              ? "approved_for_session"
              : "denied";
        writeMsg({ jsonrpc: "2.0", id: msgId, result: { decision: mapped } });
        return;
      }
      writeMsg({ jsonrpc: "2.0", id: msgId, result: { decision } });
    };

    if (opts.autoApprove || !cb.onPermissionRequest) {
      sendDecision("accept");
      return;
    }

    const isFile =
      method === "item/fileChange/requestApproval" ||
      method === "applyPatchApproval";
    const command =
      typeof params.command === "string" && params.command.trim()
        ? params.command.trim()
        : Array.isArray(params.command)
          ? params.command.map(String).join(" ")
          : undefined;
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : undefined;
    const grantRoot =
      typeof params.grantRoot === "string" && params.grantRoot.trim()
        ? params.grantRoot.trim()
        : undefined;
    const cwd =
      typeof params.cwd === "string" && params.cwd.trim()
        ? params.cwd.trim()
        : undefined;

    const options: PermissionRequestOption[] = [
      { optionId: "accept", label: opts.t("Allow"), kind: "allow_once" },
      {
        optionId: "acceptForSession",
        label: opts.t("Allow always"),
        kind: "allow_always",
      },
      { optionId: "decline", label: opts.t("Deny"), kind: "reject_once" },
    ];

    let responded = false;
    const respond = (optionId: string | null) => {
      if (responded) return;
      responded = true;
      pendingApprovals.delete(msgId);
      sendDecision(optionId || "cancel");
    };
    pendingApprovals.set(msgId, respond);

    const permReq: PermissionRequest = {
      id: String(msgId),
      toolName: isFile ? "edit_file" : "run_command",
      title: command || reason || grantRoot || opts.t("Permission requested"),
      kind: isFile ? "edit" : "execute",
      command,
      filePath: grantRoot || cwd,
      rawInput: params,
      options,
      respond,
    };

    cb.onActivity?.(opts.t("Waiting for permission..."));
    cb.onPermissionRequest(permReq);
  };

  const handleMessage = (line: string) => {
    let msg: JsonRpcEnvelope;
    try {
      msg = JSON.parse(line);
    } catch {
      cb.onRaw?.(line + "\n");
      return;
    }

    // Server-initiated approval / user-input requests (have both id and method)
    if (msg.id !== undefined && msg.method) {
      if (
        msg.method === "item/commandExecution/requestApproval" ||
        msg.method === "item/fileChange/requestApproval" ||
        msg.method === "execCommandApproval" ||
        msg.method === "applyPatchApproval"
      ) {
        handleApprovalRequest(msg.id, msg.method, msg.params ?? {});
        return;
      }
      if (msg.method === "item/tool/requestUserInput") {
        const questions = opts.parseQuestions(msg.params);
        if (questions.length > 0 && cb.onQuestion) {
          cb.onActivity?.(opts.t("Waiting for your answer..."));
          cb.onQuestion(questions);
        }
        // Unblock Codex tool turn with empty answers if interactive modal handles follow-up
        writeMsg({ jsonrpc: "2.0", id: msg.id, result: { answers: {} } });
        return;
      }
      // Reject unknown server requests cleanly so server does not hang
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Unsupported method: ${msg.method}` },
      });
      return;
    }

    // Server notifications (method without id)
    if (msg.method) {
      const params = msg.params ?? {};
      if (msg.method === "item/agentMessage/delta") {
        const delta = typeof params.delta === "string" ? params.delta : "";
        const itemId =
          typeof params.itemId === "string" ? params.itemId : "codex-text";
        if (delta) {
          streamedTextItems.add(itemId);
          if (
            hadToolSinceText &&
            accumulatedText &&
            !accumulatedText.endsWith("\n") &&
            !delta.startsWith("\n")
          ) {
            accumulatedText += "\n\n";
          }
          hadToolSinceText = false;
          accumulatedText += delta;
          cb.onActivity?.(opts.t("Writing response..."));
          cb.onText(accumulatedText, itemId);
        }
        return;
      }

      if (
        msg.method === "item/reasoning/textDelta" ||
        msg.method === "item/reasoning/summaryTextDelta"
      ) {
        const delta = typeof params.delta === "string" ? params.delta : "";
        const itemId =
          typeof params.itemId === "string" ? params.itemId : "codex-reasoning";
        if (delta) {
          streamedReasoningItems.add(itemId);
          accumulatedReasoning += delta;
          cb.onActivity?.(opts.t("Thinking..."));
          cb.onReasoning(accumulatedReasoning, itemId);
        }
        return;
      }

      if (msg.method === "item/started" || msg.method === "item/completed") {
        const item = params.item;
        if (item && typeof item === "object") {
          handleThreadItem(
            item as Record<string, unknown>,
            msg.method === "item/completed"
          );
        }
        return;
      }

      if (msg.method === "thread/tokenUsage/updated") {
        const usage = params.tokenUsage as Record<string, unknown> | undefined;
        const last = (usage?.last ?? usage?.total) as
          | Record<string, unknown>
          | undefined;
        const contextWindow = Number(usage?.modelContextWindow ?? 0);
        if (last) {
          const inp = Number(last.inputTokens ?? 0);
          const out = Number(last.outputTokens ?? 0);
          const reas = Number(last.reasoningOutputTokens ?? 0);
          const tot = Number(last.totalTokens ?? 0) || inp + out;
          lastUsage.input = inp;
          lastUsage.output = out;
          lastUsage.reasoning = reas;
          lastUsage.total = tot;
          if (inp > 0 || contextWindow > 0) {
            cb.onContextUsage?.(inp, contextWindow);
          }
        }
        return;
      }

      if (msg.method === "turn/completed") {
        turnCompleted = true;
        const turn = params.turn as Record<string, unknown> | undefined;
        const status = String(turn?.status || "").toLowerCase();
        emitFinishIfNeeded();
        if (status === "failed") {
          const errObj = turn?.error as { message?: string } | null | undefined;
          cb.onError(redact(errObj?.message || "Codex turn failed"));
          stopChildGracefully();
          finishOnce(1);
          return;
        }
        stopChildGracefully();
        finishOnce(0);
        return;
      }

      if (msg.method === "error") {
        const errObj = params.error as { message?: string } | undefined;
        const errMsg =
          (typeof params.message === "string" && params.message) ||
          errObj?.message ||
          "Codex error";
        if (params.willRetry !== true) {
          cb.onError(redact(errMsg));
        }
      }
      return;
    }

    // Responses to our client requests
    if (msg.id === initReqId) {
      if (msg.error) {
        cb.onError(redact(msg.error.message || "Codex app-server init failed"));
        stopChildGracefully();
        finishOnce(1);
        return;
      }
      initialized = true;
      writeMsg({ jsonrpc: "2.0", method: "initialized" });

      const approvalPolicy = opts.autoApprove ? "never" : "on-request";
      const sandbox = opts.autoApprove
        ? "danger-full-access"
        : opts.sandbox || "workspace-write";
      const common: Record<string, unknown> = {
        cwd: opts.cwd,
        approvalPolicy,
        sandbox,
        ...(opts.modelId ? { model: opts.modelId } : {}),
      };

      const resumeId = opts.resumeSessionId?.trim();
      if (resumeId) {
        threadReqId = sendRequest("thread/resume", {
          ...common,
          threadId: resumeId,
          excludeTurns: true,
        });
      } else {
        threadReqId = sendRequest("thread/start", common);
      }
      return;
    }

    if (msg.id === threadReqId) {
      if (msg.error) {
        cb.onError(
          redact(msg.error.message || "Codex session creation failed")
        );
        stopChildGracefully();
        finishOnce(1);
        return;
      }
      const threadObj = msg.result?.thread as
        | { id?: string }
        | undefined;
      threadId =
        (typeof threadObj?.id === "string" && threadObj.id) ||
        opts.resumeSessionId ||
        "";
      if (threadId) cb.onSession(threadId);

      cb.onActivity?.(opts.t("Analyzing and planning..."));
      const approvalPolicy = opts.autoApprove ? "never" : "on-request";
      turnReqId = sendRequest("turn/start", {
        threadId,
        cwd: opts.cwd,
        approvalPolicy,
        ...(opts.modelId ? { model: opts.modelId } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
        input: buildTurnInput(opts.promptText, opts.imageFiles),
      });
      return;
    }

    if (msg.id === turnReqId) {
      if (msg.error) {
        cb.onError(redact(msg.error.message || "Codex turn failed to start"));
        stopChildGracefully();
        finishOnce(1);
        return;
      }
      const turnObj = msg.result?.turn as { id?: string } | undefined;
      if (typeof turnObj?.id === "string" && turnObj.id) {
        turnId = turnObj.id;
      }
    }
  };

  let buffer = "";
  let discardingOversized = false;
  child.stdout?.on("data", (chunk: string | Buffer) => {
    const chunkStr = typeof chunk === "string" ? chunk : chunk.toString("utf8");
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
        handleMessage(line);
      } catch (e) {
        console.error("[vault-agents] error handling Codex event:", redact(e));
      }
    }
  });

  child.stderr?.on("data", (chunk: string | Buffer) => {
    cb.onRaw?.(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  });

  child.on("error", (e: NodeJS.ErrnoException) => {
    if (doneCalled) return;
    cb.onError(opts.spawnErrorMessage(e));
    finishOnce(-1);
  });

  child.on("close", (code) => {
    if (shutdownTimer !== null) {
      clearTimeout(shutdownTimer);
      shutdownTimer = null;
    }
    if (doneCalled) return;
    if (
      !initialized &&
      !aborted &&
      !turnCompleted &&
      opts.onUnsupportedAppServer
    ) {
      fallbackHandle = opts.onUnsupportedAppServer();
      return;
    }
    emitFinishIfNeeded();
    finishOnce(turnCompleted ? 0 : (code ?? -1));
  });

  const initReqId = sendRequest("initialize", {
    clientInfo: { name: "vault-agents", version: "0.7.2" },
  });

  return {
    abort: () => {
      if (fallbackHandle) {
        fallbackHandle.abort();
        return;
      }
      aborted = true;
      if (shutdownTimer !== null) {
        clearTimeout(shutdownTimer);
        shutdownTimer = null;
      }
      for (const respond of [...pendingApprovals.values()]) {
        respond(null);
      }
      pendingApprovals.clear();
      if (threadId && turnId) {
        try {
          child.stdin?.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: nextReqId++,
              method: "turn/interrupt",
              params: { threadId, turnId },
            }) + "\n"
          );
        } catch {
          // ignore
        }
      }
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      opts.killChild(child, true);
    },
  };
}
