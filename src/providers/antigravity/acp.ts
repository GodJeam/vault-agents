import type { ChildProcess } from "child_process";
import { readFileSync, statSync } from "fs";
import { extname } from "path";
import type {
  AgentQuestion,
  PermissionRequest,
  PermissionRequestOption,
  RunHandle,
  StreamCallbacks,
} from "../../core/types";
import { redact } from "../../core/redact";
import { substitute } from "../../i18n";
import { MAX_STREAM_LINE_BYTES } from "../base";

const MAX_ACP_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface AcpDiscoveredModel {
  modelId: string;
  name?: string;
}

export interface AcpRunOptions {
  child: ChildProcess;
  cwd: string;
  promptText: string;
  imageFiles?: string[];
  resumeSessionId?: string;
  modelId?: string;
  effort?: string;
  modelLocksEffort: boolean;
  autoApprove: boolean;
  t: (text: string) => string;
  extractToolTitle: (toolName: string, input: unknown, stateTitle?: string) => string;
  parseQuestions: (input: unknown) => AgentQuestion[];
  killChild: (child: ChildProcess, watch?: boolean) => void;
  spawnErrorMessage: (err: NodeJS.ErrnoException) => string;
  onModelsDiscovered?: (models: AcpDiscoveredModel[]) => void;
  onUnsupportedAcp?: () => RunHandle;
}

function extractAcpTextOutput(update: Record<string, unknown>): unknown {
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    return update.rawOutput;
  }
  const content = update.content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.text === "string" && obj.text) {
        texts.push(obj.text);
      } else if (
        obj.content &&
        typeof obj.content === "object" &&
        typeof (obj.content as Record<string, unknown>).text === "string"
      ) {
        texts.push((obj.content as Record<string, unknown>).text as string);
      }
    }
    if (texts.length > 0) return texts.join("\n");
  }
  return undefined;
}

function buildAcpPromptBlocks(
  promptText: string,
  imageFiles: string[] = []
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const filePath of imageFiles) {
    const mime = IMAGE_MIME_BY_EXT[extname(filePath).toLowerCase()];
    if (!mime) continue;
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_ACP_IMAGE_BYTES) {
        continue;
      }
      const data = readFileSync(filePath).toString("base64");
      blocks.push({ type: "image", mimeType: mime, data });
    } catch {
      // Ignore unreadable image; path reference remains in promptText
    }
  }
  blocks.push({ type: "text", text: promptText });
  return blocks;
}

function extractFieldString(
  obj: Record<string, unknown> | null,
  keys: string[]
): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * Drive a single turn over Antigravity's Agent Client Protocol (`agy acp --stdio`),
 * supporting live streaming, context usage updates, tool calls, `ask_question`,
 * and interactive `session/request_permission` approvals over stdin/stdout JSON-RPC.
 */
export function runAntigravityAcpTurn(
  opts: AcpRunOptions,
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
  let sessionId = "";
  let sessionReqId = -1;
  let setModelReqId = -1;
  let setEffortReqId = -1;
  let promptReqId = -1;
  let pendingEffortToSet = "";

  let accumulatedText = "";
  let accumulatedReasoning = "";
  let hadToolSinceText = false;
  const toolCalls = new Map<
    string,
    { name: string; title: string; input: unknown }
  >();
  const emittedQuestionSteps = new Set<string>();
  const pendingPermissions = new Map<
    string | number,
    (optionId: string | null) => void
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

  const sendPrompt = () => {
    if (aborted || !sessionId) return;
    cb.onActivity?.(opts.t("Analyzing and planning..."));
    promptReqId = sendRequest("session/prompt", {
      sessionId,
      prompt: buildAcpPromptBlocks(opts.promptText, opts.imageFiles),
    });
  };

  const sendEffortOrPrompt = () => {
    if (pendingEffortToSet && sessionId) {
      const effort = pendingEffortToSet;
      pendingEffortToSet = "";
      setEffortReqId = sendRequest("session/set_config_option", {
        sessionId,
        configId: "thought_level",
        value: effort,
      });
      return;
    }
    sendPrompt();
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

  const handleSessionUpdate = (update: Record<string, unknown>) => {
    const kind = String(update.sessionUpdate || "");

    if (kind === "agent_message_chunk") {
      const content = update.content as Record<string, unknown> | undefined;
      const text =
        content && content.type === "text" && typeof content.text === "string"
          ? content.text
          : "";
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
        cb.onActivity?.(opts.t("Writing response..."));
        cb.onText(accumulatedText, "acp-text");
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const content = update.content as Record<string, unknown> | undefined;
      const text =
        content && content.type === "text" && typeof content.text === "string"
          ? content.text
          : "";
      if (text) {
        accumulatedReasoning += text;
        cb.onActivity?.(opts.t("Thinking..."));
        cb.onReasoning(accumulatedReasoning, "acp-thought");
      }
      return;
    }

    if (kind === "usage_update") {
      const used = Number(update.used ?? 0);
      const size = Number(update.size ?? 0);
      if (used > 0 || size > 0) {
        cb.onContextUsage?.(used, size);
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId || `acp-tool-${Date.now()}`);
      const prev = toolCalls.get(callId);
      const toolName = String(update.name || prev?.name || "tool");
      const params =
        update.rawInput !== undefined
          ? update.rawInput
          : update.args !== undefined
            ? update.args
            : prev?.input;
      const rawTitle =
        typeof update.title === "string" ? update.title : undefined;
      const title =
        opts.extractToolTitle(toolName, params, rawTitle) ||
        prev?.title ||
        toolName;
      toolCalls.set(callId, { name: toolName, title, input: params });

      if (toolName === "ask_question" || toolName === "question") {
        const questions = opts.parseQuestions(params);
        const qSummary = questions[0]?.question || opts.t("Agent question");
        if (questions.length > 0 && !emittedQuestionSteps.has(callId)) {
          emittedQuestionSteps.add(callId);
          cb.onQuestion?.(questions);
        }
        cb.onActivity?.(opts.t("Waiting for your answer..."));
        cb.onStep({
          id: callId,
          tool: toolName,
          title: qSummary,
          state: "completed",
          input: params,
          output: extractAcpTextOutput(update),
        });
        return;
      }

      const status = String(update.status || "in_progress").toLowerCase();
      const isError =
        status === "failed" || status === "error" || status === "cancelled";
      const isDone = status === "completed" || isError;
      if (accumulatedText) hadToolSinceText = true;

      if (!isDone) {
        cb.onActivity?.(substitute(opts.t("Running: $1"), title));
      } else {
        cb.onActivity?.(opts.t("Analyzing and planning..."));
      }

      cb.onStep({
        id: callId,
        tool: toolName,
        title,
        state: isDone ? (isError ? "error" : "completed") : "running",
        input: params,
        output: extractAcpTextOutput(update),
      });
    }
  };

  const handlePermissionRequest = (msg: JsonRpcMessage) => {
    const reqId = msg.id;
    if (reqId === undefined) return;
    const params = msg.params ?? {};
    const toolCall =
      params.toolCall && typeof params.toolCall === "object"
        ? (params.toolCall as Record<string, unknown>)
        : {};
    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options: PermissionRequestOption[] = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
      .map((o) => ({
        optionId: String(o.optionId || ""),
        label: String(o.name || o.optionId || ""),
        kind: typeof o.kind === "string" ? o.kind : undefined,
      }))
      .filter((o) => Boolean(o.optionId));

    const sendOutcome = (optionId: string | null) => {
      writeMsg({
        jsonrpc: "2.0",
        id: reqId,
        result: {
          outcome: optionId
            ? { outcome: "selected", optionId }
            : { outcome: "cancelled" },
        },
      });
    };

    if (opts.autoApprove) {
      const allowOpt =
        options.find((o) => /^allow/i.test(o.kind || "") || /^allow/i.test(o.optionId)) ||
        options[0];
      sendOutcome(allowOpt?.optionId ?? null);
      return;
    }

    const toolName = String(toolCall.name || "tool");
    const rawInput =
      toolCall.rawInput !== undefined ? toolCall.rawInput : toolCall.args;
    const inputObj =
      rawInput && typeof rawInput === "object"
        ? (rawInput as Record<string, unknown>)
        : null;
    const rawTitle =
      typeof toolCall.title === "string" ? toolCall.title : undefined;
    const title = opts.extractToolTitle(toolName, rawInput, rawTitle);

    if (!cb.onPermissionRequest) {
      sendOutcome(null);
      cb.onError(`Permission required for ${toolName}: ${title}`);
      return;
    }

    let answered = false;
    const respond = (optionId: string | null) => {
      if (answered) return;
      answered = true;
      pendingPermissions.delete(reqId);
      sendOutcome(optionId);
      if (!aborted) {
        cb.onActivity?.(opts.t("Analyzing and planning..."));
      }
    };
    pendingPermissions.set(reqId, respond);

    const permReq: PermissionRequest = {
      id: String(reqId),
      toolName,
      title,
      kind: typeof toolCall.kind === "string" ? toolCall.kind : undefined,
      command: extractFieldString(inputObj, ["CommandLine", "command", "cmd"]),
      filePath: extractFieldString(inputObj, [
        "Path",
        "TargetFile",
        "AbsolutePath",
        "filePath",
        "file_path",
        "path",
      ]),
      rawInput,
      options:
        options.length > 0
          ? options
          : [
              { optionId: "allow", label: opts.t("Allow"), kind: "allow_once" },
              { optionId: "deny", label: opts.t("Deny"), kind: "reject_once" },
            ],
      respond,
    };

    cb.onActivity?.(opts.t("Waiting for permission..."));
    cb.onPermissionRequest(permReq);
  };

  const handleMessage = (line: string) => {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      cb.onRaw?.(line + "\n");
      return;
    }

    // Server-initiated permission request
    if (msg.method === "session/request_permission") {
      handlePermissionRequest(msg);
      return;
    }

    // Server-initiated streaming update notification
    if (msg.method === "session/update") {
      const update = msg.params?.update;
      if (update && typeof update === "object") {
        handleSessionUpdate(update as Record<string, unknown>);
      }
      return;
    }

    // Responses to our client requests
    if (msg.id === initReqId) {
      if (msg.error) {
        cb.onError(msg.error.message || "ACP initialize failed");
        stopChildGracefully();
        finishOnce(1);
        return;
      }
      initialized = true;
      const resumeId = opts.resumeSessionId?.trim();
      if (resumeId) {
        sessionReqId = sendRequest("session/resume", {
          sessionId: resumeId,
          cwd: opts.cwd,
          mcpServers: [],
        });
      } else {
        sessionReqId = sendRequest("session/new", {
          cwd: opts.cwd,
          mcpServers: [],
        });
      }
      return;
    }

    if (msg.id === sessionReqId) {
      if (msg.error) {
        const errMsg = msg.error.message || "ACP session creation failed";
        cb.onError(errMsg);
        stopChildGracefully();
        finishOnce(1);
        return;
      }
      const res = msg.result ?? {};
      const sid =
        (typeof res.sessionId === "string" && res.sessionId) ||
        opts.resumeSessionId ||
        "";
      sessionId = sid;
      if (sessionId) cb.onSession(sessionId);

      // Harvest model list & labels from session/new or session/resume
      const modelsObj = res.models as
        | { availableModels?: AcpDiscoveredModel[]; currentModelId?: string }
        | undefined;
      if (Array.isArray(modelsObj?.availableModels) && modelsObj.availableModels.length > 0) {
        opts.onModelsDiscovered?.(modelsObj.availableModels);
      }

      const desiredModel = opts.modelId?.trim() || "";
      const currentModel = modelsObj?.currentModelId || "";
      pendingEffortToSet =
        !opts.modelLocksEffort && opts.effort ? opts.effort : "";

      if (desiredModel && desiredModel !== currentModel) {
        setModelReqId = sendRequest("session/set_model", {
          sessionId,
          modelId: desiredModel,
        });
      } else {
        sendEffortOrPrompt();
      }
      return;
    }

    if (msg.id === setModelReqId) {
      if (msg.error) {
        cb.onError(msg.error.message || "Failed to select model");
        stopChildGracefully();
        finishOnce(1);
        return;
      }
      sendEffortOrPrompt();
      return;
    }

    if (msg.id === setEffortReqId) {
      // If thought_level config option isn't supported for this model, proceed anyway
      sendPrompt();
      return;
    }

    if (msg.id === promptReqId) {
      turnCompleted = true;
      if (msg.error) {
        cb.onError(msg.error.message || "ACP prompt failed");
        stopChildGracefully();
        finishOnce(1);
        return;
      }
      const res = msg.result ?? {};
      const usage = (res.usage as Record<string, unknown> | undefined) ?? {};
      const inputTokens = Number(usage.inputTokens ?? 0);
      const outputTokens = Number(usage.outputTokens ?? 0);
      const reasoningTokens = Number(usage.thoughtTokens ?? 0);
      const cacheRead = Number(usage.cachedReadTokens ?? 0);
      const cacheWrite = Number(usage.cachedWriteTokens ?? 0);
      const totalTokens =
        Number(usage.totalTokens ?? 0) ||
        inputTokens + outputTokens + reasoningTokens;
      if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
        cb.onFinish({
          tokens: {
            total: totalTokens,
            input: inputTokens,
            output: outputTokens,
            reasoning: reasoningTokens,
            ...(cacheRead > 0 || cacheWrite > 0
              ? { cache: { read: cacheRead, write: cacheWrite } }
              : {}),
          },
          cost: 0,
        });
      }
      stopChildGracefully();
      finishOnce(0);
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
        console.error("[vault-agents] error handling ACP message:", redact(e));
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
      opts.onUnsupportedAcp
    ) {
      fallbackHandle = opts.onUnsupportedAcp();
      return;
    }
    finishOnce(turnCompleted ? 0 : (code ?? -1));
  });

  // Kick off the ACP handshake
  const initReqId = sendRequest("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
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
      for (const respond of [...pendingPermissions.values()]) {
        respond(null);
      }
      pendingPermissions.clear();
      if (sessionId) {
        writeMsg({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId },
        });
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
