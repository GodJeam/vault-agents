import { isAbsolute, join } from "path";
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
import { buildGenericCatalog } from "../../core/modelCatalog";
import { substitute } from "../../i18n";
import { BaseCliRunner, MAX_STREAM_LINE_BYTES } from "../base";
import { AGENT_ICON_IDS } from "../../shared/agentIcons";
import type { PiMessage, PiStreamEvent } from "./types";

export const PI_DESCRIPTOR: ProviderDescriptor = {
  id: "pi",
  displayName: "Pi Coding Agent CLI",
  shortName: "Pi",
  icon: AGENT_ICON_IDS.pi,
  defaultBinary: "pi",
  defaultModel: "",
  binaryDesc:
    "Command or full path to the pi executable. Usually 'pi' " +
    "is enough if it is on your PATH.",
  modelDesc:
    "Leave on default to use your Pi config, or pick a model from " +
    "'pi --list-models'.",
  included: false,
  supportsSessions: "local-db",
  supportsUsageStats: true,
  supportsDbCleanup: false,
  effortConfig: {
    mode: "option",
    optionKey: "thinking",
    defaultEfforts: ["off", "minimal", "low", "medium", "high", "xhigh"],
    respectEmptyCatalogEfforts: true,
  },
  options: [
    {
      key: "provider",
      label: "Provider",
      desc: "Optional model provider for Pi (e.g. anthropic, openai, google).",
      type: "text",
      placeholder: "e.g. anthropic",
      default: "",
    },
    {
      key: "thinking",
      label: "Reasoning effort",
      desc: "Thinking level passed to Pi (--thinking).",
      type: "select",
      default: "",
      choices: [
        { value: "", label: "(default)" },
        { value: "off", label: "Off" },
        { value: "minimal", label: "Minimal" },
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra high" },
      ],
    },
  ],
};

export interface PiStreamState {
  accumulatedText: string;
  accumulatedReasoning: string;
  toolTitles: Map<string, { tool: string; title: string; input: unknown }>;
  emittedUsage?: boolean;
}

export class PiRunner extends BaseCliRunner implements AgentProvider {
  readonly descriptor = PI_DESCRIPTOR;
  readonly id: EngineType = "pi";
  readonly displayName = "Pi Coding Agent CLI";
  readonly engine: EngineType = "pi";
  readonly included = false;

  private cachedModels: string[] | null = null;
  private cachedCatalog: ModelCatalogEntry[] | null = null;
  private cachedModelsBin = "";
  private inflightModels: Promise<string[]> | null = null;
  private inflightModelsBin = "";
  private contextLimits = new Map<string, number>();
  private thinkingSupport = new Map<string, boolean>();

  constructor(plugin: RunnerHost) {
    super(plugin);
  }

  private getConfig() {
    return this.plugin.getEngineConfig("pi");
  }

  private getBin(): string {
    return this.resolveBinaryPath(this.getConfig().binary || "pi");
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
    if (this.cachedCatalog && this.cachedModelsBin === this.getBin()) {
      return this.cachedCatalog;
    }
    return [];
  }

  private parseContextWindowToken(raw: string): number {
    const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])$/);
    if (!m) return 0;
    const val = parseFloat(m[1]);
    const unit = m[2].toUpperCase();
    return Math.round(val * (unit === "M" ? 1_000_000 : 1_000));
  }

  async getVersion(): Promise<string> {
    return this.fetchCliVersion(this.getBin(), "pi");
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
    try {
      const out = await this.execCli(bin, ["--list-models"]);
      const models: string[] = [];
      const effortsByModel = new Map<string, string[]>();
      const piEfforts = ["off", "minimal", "low", "medium", "high", "xhigh"];
      for (const line of out.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (
          !trimmed ||
          trimmed.startsWith("No models") ||
          trimmed.startsWith("Warning:") ||
          trimmed.startsWith("/")
        ) {
          continue;
        }
        const cols = trimmed.split(/\s{2,}|\s+/);
        if (cols.length >= 2) {
          const prov = cols[0];
          const mod = cols[1];
          if (
            prov.toLowerCase() === "provider" &&
            mod.toLowerCase() === "model"
          ) {
            continue;
          }
          if (
            /^[a-zA-Z0-9_.-]+$/.test(prov) &&
            /^[a-zA-Z0-9_.:/+-]+$/.test(mod)
          ) {
            const full = mod.includes("/") ? mod : `${prov}/${mod}`;
            if (!models.includes(full)) models.push(full);
            if (cols[2]) {
              const ctx = this.parseContextWindowToken(cols[2]);
              if (ctx > 0) {
                this.contextLimits.set(full, ctx);
                this.contextLimits.set(mod, ctx);
              }
            }
            if (cols[4]) {
              const supportsThinking = cols[4].toLowerCase() !== "no";
              this.thinkingSupport.set(full, supportsThinking);
              effortsByModel.set(full, supportsThinking ? piEfforts : []);
            } else {
              effortsByModel.set(full, piEfforts);
            }
            continue;
          }
        }
        const firstToken = cols[0];
        if (
          firstToken &&
          /^[a-zA-Z0-9_.:/+-]+$/.test(firstToken) &&
          firstToken.toLowerCase() !== "provider" &&
          firstToken.toLowerCase() !== "model" &&
          !models.includes(firstToken)
        ) {
          models.push(firstToken);
          effortsByModel.set(firstToken, piEfforts);
        }
      }
      if (models.length > 0) {
        this.cachedModels = models;
        this.cachedCatalog = buildGenericCatalog(models, {
          contextLimits: this.contextLimits,
          effortsByModel,
        });
        this.cachedModelsBin = bin;
        return models;
      }
    } catch {
      // ignore if pi is not installed
    }
    return [];
  }

  async listSessions(): Promise<SessionInfo[]> {
    return this.listHistorySessions("pi");
  }

  async renameSession(_sessionId: string, _title: string): Promise<void> {}

  async deleteSession(_sessionId: string): Promise<void> {}

  async getModelContextLimit(model: string): Promise<number> {
    const target = model.trim() || this.getConfig().model.trim();
    if (target) {
      if (this.contextLimits.size === 0) {
        await this.listModels().catch(() => {});
      }
      const exact = this.contextLimits.get(target);
      if (exact && exact > 0) return exact;
      const bare = target.includes("/")
        ? target.slice(target.indexOf("/") + 1)
        : target;
      const byBare = this.contextLimits.get(bare);
      if (byBare && byBare > 0) return byBare;
    }
    return this.estimateModelContextLimit(target, 200_000);
  }

  async getSessionTokens(
    sessionId: string
  ): Promise<{ input: number; output: number }> {
    return this.getHistorySessionTokens(sessionId);
  }

  async getUsageStats(): Promise<UsageStats> {
    return this.computeHistoryUsageStats("pi");
  }

  public buildArgs(req: RunRequest): string[] {
    const s = this.plugin.settings;
    const cfg = this.getConfig();
    const cwd = req.cwd ?? this.getVaultPath() ?? undefined;

    const args = ["--print", "--mode", "json"];

    const sid = req.sessionId !== undefined ? req.sessionId : s.sessionId;
    if (sid) {
      args.push("--session", sid);
    }

    const model = cfg.model.trim();
    if (model) {
      args.push("--model", model);
    }

    const provider = cfg.options.provider?.trim();
    if (provider && !model.includes("/")) {
      args.push("--provider", provider);
    }

    const thinking = cfg.options.thinking?.trim();
    if (thinking && !model.includes(":")) {
      args.push("--thinking", thinking);
    }

    // Stop CLI option parsing before positional `@<filepath>` and prompt args
    args.push("--");

    // Pi natively supports `@<filepath>` for both text and image attachments
    for (const f of req.fileAttachments) {
      const fullPath = !isAbsolute(f) && cwd ? join(cwd, f) : f;
      args.push(`@${fullPath}`);
    }

    args.push(req.prompt);
    return args;
  }

  private createStreamState(): PiStreamState {
    return {
      accumulatedText: "",
      accumulatedReasoning: "",
      toolTitles: new Map(),
      emittedUsage: false,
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
    state: PiStreamState = this.createStreamState()
  ): void {
    if (line.length > MAX_STREAM_LINE_BYTES) {
      cb.onRaw?.(`[omitted event of ${line.length} bytes]\n`);
      return;
    }
    let ev: PiStreamEvent;
    try {
      ev = JSON.parse(line);
    } catch {
      cb.onRaw?.(line + "\n");
      return;
    }

    // 1. Session header
    if (ev.type === "session") {
      const sid = ev.id || ev.sessionId;
      if (typeof sid === "string" && sid) {
        cb.onSession(sid);
      }
      cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
      return;
    }

    if (ev.type === "agent_start" || ev.type === "turn_start") {
      cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
      return;
    }

    // 2. Incremental message_update
    if (ev.type === "message_update" && ev.assistantMessageEvent) {
      const ame = ev.assistantMessageEvent;
      if (ame.type === "text_delta" && typeof ame.delta === "string") {
        state.accumulatedText += ame.delta;
        cb.onActivity?.(this.plugin.t("Writing response..."));
        cb.onText(state.accumulatedText, String(ame.contentIndex ?? 0));
      } else if (
        ame.type === "thinking_delta" &&
        typeof ame.delta === "string"
      ) {
        state.accumulatedReasoning += ame.delta;
        cb.onActivity?.(this.plugin.t("Thinking..."));
        cb.onReasoning(
          state.accumulatedReasoning,
          String(ame.contentIndex ?? 0)
        );
      }
      return;
    }

    // 3. Tool execution lifecycle
    if (ev.type === "tool_execution_start") {
      const stepId = String(ev.toolCallId || `step-${Date.now()}`);
      const toolName = String(ev.toolName || "tool");
      const input = ev.args;
      const title = this.extractCommonToolTitle(toolName, input);
      state.toolTitles.set(stepId, { tool: toolName, title, input });
      cb.onActivity?.(substitute(this.plugin.t("Running: $1"), title));
      cb.onStep({
        id: stepId,
        tool: toolName,
        title,
        state: "running",
        input,
      });
      return;
    }

    if (ev.type === "tool_execution_end") {
      const stepId = String(ev.toolCallId || `step-${Date.now()}`);
      const prev = state.toolTitles.get(stepId);
      const toolName = prev?.tool || String(ev.toolName || "tool");
      const title = prev?.title || this.extractCommonToolTitle(toolName, ev.args);
      const isErr = Boolean(ev.isError);
      cb.onActivity?.(this.plugin.t("Analyzing and planning..."));
      cb.onStep({
        id: stepId,
        tool: toolName,
        title,
        state: isErr ? "error" : "completed",
        input: prev?.input ?? ev.args,
        output: ev.result,
      });
      return;
    }

    // 4. Message end / Agent end with final text and usage
    if (ev.type === "message_end" && ev.message) {
      if (ev.message.role === "assistant") {
        this.extractPiMessageUsage(ev.message, cb, state, false);
      }
      return;
    }

    if (ev.type === "agent_end" && Array.isArray(ev.messages)) {
      const assistantMsgs = ev.messages.filter((m) => m?.role === "assistant");
      const lastAssistant = assistantMsgs[assistantMsgs.length - 1];
      if (lastAssistant) {
        this.extractPiMessageUsage(lastAssistant, cb, state, true);
      }
      return;
    }

    // 5. Error event
    if (ev.type === "error" || ev.error) {
      const msg =
        typeof ev.error === "string"
          ? ev.error
          : ev.error?.message || JSON.stringify(ev.error || ev);
      cb.onError(String(msg));
    }
  }

  private extractPiMessageUsage(
    msg: PiMessage,
    cb: StreamCallbacks,
    state: PiStreamState,
    fromAgentEnd: boolean
  ): void {
    if (msg.stopReason === "error" && msg.errorMessage) {
      cb.onError(msg.errorMessage);
    }
    if (Array.isArray(msg.content)) {
      const textBlocks: string[] = [];
      const thinkingBlocks: string[] = [];
      for (const block of msg.content) {
        if (
          block?.type === "text" &&
          typeof block.text === "string" &&
          block.text.trim()
        ) {
          textBlocks.push(block.text);
        } else if (
          block?.type === "thinking" &&
          typeof block.thinking === "string" &&
          block.thinking.trim()
        ) {
          thinkingBlocks.push(block.thinking);
        }
      }
      if (textBlocks.length > 0) {
        state.accumulatedText = textBlocks.join("\n\n");
        cb.onText(state.accumulatedText, "final");
      }
      if (thinkingBlocks.length > 0) {
        state.accumulatedReasoning = thinkingBlocks.join("\n\n");
        cb.onReasoning(state.accumulatedReasoning, "final");
      }
    }
    // Pi emits message_end per turn and then agent_end with the same trailing
    // assistant message; avoid double-counting tokens and cost on agent_end.
    if (msg.usage && (!fromAgentEnd || !state.emittedUsage)) {
      const u = msg.usage;
      const input = Number(u.input ?? 0);
      const output = Number(u.output ?? 0);
      const cacheRead = Number(u.cacheRead ?? 0);
      const cacheWrite = Number(u.cacheWrite ?? 0);
      const total = Number(u.totalTokens ?? 0) || input + output;
      if (total > 0) {
        state.emittedUsage = true;
        cb.onFinish({
          tokens: {
            total,
            input,
            output,
            cache:
              cacheRead > 0 || cacheWrite > 0
                ? { read: cacheRead, write: cacheWrite }
                : undefined,
          },
          cost: typeof u.cost?.total === "number" ? u.cost.total : undefined,
        });
      }
    }
  }
}
