import {
  Component,
  ItemView,
  Menu,
  Notice,
  WorkspaceLeaf,
  setIcon,
} from "obsidian";
import type VaultAgentsPlugin from "../../main";
import type { AgentProvider } from "../../core/provider";
import type {
  FinishInfo,
  RunHandle,
  EngineType,
} from "../../core/types";
import { substitute } from "../../i18n";
import {
  AgentSuggestModal,
  ConfirmModal,
  RenameModal,
  StatsModal,
  confirmAutoApproveModal,
  type AgentItem,
} from "../../shared/modals";
import { openProviderModelPicker } from "../../shared/modelPicker";
import {
  applyBaseModelChoice,
  applyEffortChoice,
  formatEffortLabel,
  resolveActiveModelState,
} from "../../core/modelCatalog";
import { renderAgentIcon } from "../../shared/agentIcons";
import type { TurnContext, SessionStats } from "./types";
import {
  AssistantBubble,
  renderHistoryAssistantRow,
  renderUserBubble,
  renderErrorBubble,
  renderPermissionBubble,
  metaWithCopy,
} from "./messageBubble";
import { isPermissionError } from "../../core/permissionError";
import { redact } from "../../core/redact";
import { SuggestPopup } from "./suggestPopup";
import { AttachmentManager } from "./attachmentManager";
import {
  buildLocalContinuationPrompt,
  fetchDisplayedSessions,
  invalidateSessionListCache,
} from "./sessionControls";

export const CHAT_VIEW_TYPE = "opencode-chat-view";

export class ChatView extends ItemView {
  plugin: VaultAgentsPlugin;
  private messagesEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private contextBar!: HTMLElement;
  private contextLabelEl!: HTMLElement;
  private contextClearBtn!: HTMLButtonElement;
  private sessionSelect!: HTMLSelectElement;
  private pinBtn!: HTMLButtonElement;
  private renameBtn!: HTMLButtonElement;
  private deleteBtn!: HTMLButtonElement;
  private agentBtn!: HTMLButtonElement;
  private modelBtn!: HTMLButtonElement;
  private effortBtn!: HTMLButtonElement;
  private sendBtn!: HTMLButtonElement;
  private stopBtn!: HTMLButtonElement;
  private statsBar!: HTMLElement;
  private contextEl!: HTMLElement;
  private contextFillEl!: HTMLElement;
  private attachmentManager!: AttachmentManager;
  private suggestPopup!: SuggestPopup;
  private viewSession: string;
  private pendingUser: { text: string; contextLabel?: string } | null = null;
  private currentProc: RunHandle | null = null;
  private runSeq = 0;
  private populateSeq = 0;
  private contextSeq = 0;
  private closed = false;
  private lastEngineModelKey = "";
  private running = false;
  private dispatching = false;
  private pendingQueuedAnswer: string | null = null;
  private stopFallbackTimer: number | null = null;
  private context: TurnContext | null = null;
  private renderTimer: number | null = null;
  private hadStreamError = false;
  private stoppedByUser = false;
  private lastStderr = "";
  private stats: SessionStats = { input: 0, output: 0, total: 0, cost: 0 };
  private contextLimit = 0;
  private contextUsed = 0;
  private contextBaseInput = 0;
  private contextRunInput = 0;
  private activityTimer: number | null = null;
  private activeBubble: AssistantBubble | null = null;
  private sessionRenderComponent: Component | null = null;
  private autoScrollEnabled = true;
  private autoApproveBtn!: HTMLButtonElement;
  private autoApproveHintShown = false;
  private lastRun: { prompt: string; fileAttachments: string[] } | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: VaultAgentsPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.viewSession = plugin.settings.sessionId;
  }

  getRunner(): AgentProvider {
    return this.plugin.getRunnerForSession(this.viewSession);
  }

  /** Session currently displayed in this chat view (for history retention). */
  getSessionId(): string {
    return this.viewSession;
  }

  /** Engine for the shown session (falls back to the global engine). */
  private sessionEngine(): EngineType {
    const id = this.viewSession;
    const map = this.plugin.settings.sessionEngines;
    return (id && map?.[id]) || this.plugin.settings.engine;
  }

  /** Active model id for the given engine via its EngineConfig. */
  private activeModelFor(engine: EngineType): string {
    const cfg = this.plugin.getEngineConfig(engine);
    const provider = this.plugin.registry.get(engine);
    return cfg.model || provider?.descriptor.defaultModel || "";
  }

  /** Human-readable label for an engine from the provider descriptor. */
  private engineLabel(engine: EngineType): string {
    const provider = this.plugin.registry.get(engine);
    return provider?.costNote || provider?.displayName || engine;
  }

  assistantLabel(): string {
    const desc = this.getRunner().descriptor;
    return this.plugin.t(desc.shortName);
  }

  assistantIcon(): string {
    return this.getRunner().descriptor.icon || "bot";
  }

  getViewType(): string {
    return CHAT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.plugin.t("Vault Agents chat");
  }

  getIcon(): string {
    return "bot";
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    const container = this.contentEl;
    container.empty();
    container.addClass("opencode-chat");

    this.messagesEl = container.createDiv({ cls: "opencode-messages" });
    this.autoScrollEnabled = true;
    this.messagesEl.addEventListener("scroll", () => {
      this.autoScrollEnabled = this.isNearBottom();
    });
    this.buildContextBar(container);
    this.attachmentManager = new AttachmentManager(
      container,
      this.app,
      this.plugin
    );
    this.buildStatsBar(container);
    this.buildInputArea(container);

    // Keep @ file suggestions reactive when vault files change
    const inv = () => this.suggestPopup?.invalidateVaultCache();
    this.registerEvent(this.app.vault.on("create", inv));
    this.registerEvent(this.app.vault.on("delete", inv));
    this.registerEvent(this.app.vault.on("rename", inv));

    void this.populateSessionSelect().then(() => {
      if (!this.closed) {
        this.loadHistoryForSession(this.viewSession);
      }
    });
    this.warmActiveModelCatalog();
  }

  private warmActiveModelCatalog(): void {
    const provider = this.getRunner();
    const { isFresh } = this.plugin.getCatalogSnapshot(provider);
    if (isFresh || !provider.listModelCatalog) return;
    if (provider.isAvailable && !provider.isAvailable()) return;
    void provider
      .listModelCatalog(false)
      .then((entries) => {
        if (entries.length > 0) {
          this.plugin.saveModelCatalog(provider, entries);
          if (!this.closed && this.sessionEngine() === provider.id) {
            this.updateModelBtn();
          }
        }
      })
      .catch(() => {
        // Silent background pre-warm
      });
  }

  onClose(): Promise<void> {
    this.closed = true;
    this.runSeq++;
    this.populateSeq++;
    this.contextSeq++;
    this.pendingQueuedAnswer = null;
    this.currentProc?.abort();
    this.currentProc = null;
    if (this.stopFallbackTimer !== null) {
      clearTimeout(this.stopFallbackTimer);
      this.stopFallbackTimer = null;
    }
    if (this.activityTimer !== null) {
      clearInterval(this.activityTimer);
      this.activityTimer = null;
    }
    if (this.renderTimer !== null) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    this.activeBubble?.dispose();
    this.activeBubble = null;
    if (this.sessionRenderComponent) {
      this.removeChild(this.sessionRenderComponent);
      this.sessionRenderComponent = null;
    }
    return super.onClose();
  }

  setContext(ctx: TurnContext): void {
    this.context = ctx;
    this.updateContextBar();
  }

  focusInput(): void {
    this.inputEl?.focus();
  }

  sendText(text: string): void {
    void this.dispatchPrompt(text);
  }

  startNewSession(silent = false, persist = true): void {
    if (this.running || this.dispatching) {
      new Notice(this.plugin.t("There is already a request in progress."));
      return;
    }
    this.viewSession = "";
    this.plugin.settings.sessionId = "";
    this.attachmentManager?.clear();
    if (persist) void this.plugin.saveSettings(false);
    void this.populateSessionSelect();
    this.loadHistoryForSession("");
    if (!silent) {
      new Notice(
        this.plugin.t("New session: the next message will start from scratch.")
      );
    }
  }

  private buildContextBar(container: HTMLElement): void {
    this.contextBar = container.createDiv({ cls: "opencode-context-bar" });

    this.contextLabelEl = this.contextBar.createSpan({
      cls: "opencode-context-label",
    });
    this.contextClearBtn = this.contextBar.createEl("button", {
      cls: "opencode-icon-btn hidden",
      attr: {
        type: "button",
        title: this.plugin.t("Remove the attached context"),
        "aria-label": this.plugin.t("Remove the attached context"),
      },
    });
    setIcon(this.contextClearBtn, "x");
    this.contextClearBtn.addEventListener("click", () => {
      this.context = null;
      this.updateContextBar();
    });

    this.contextBar.createSpan({ cls: "opencode-context-spacer" });

    this.sessionSelect = this.contextBar.createEl("select", {
      cls: "opencode-session-select",
      attr: { "aria-label": this.plugin.t("Session ID") },
    });
    this.sessionSelect.addEventListener("change", () => {
      const v = this.sessionSelect.value;
      if (this.running || this.dispatching) {
        this.sessionSelect.value = this.viewSession || "";
        new Notice(this.plugin.t("There is already a request in progress."));
        return;
      }
      if (v !== this.viewSession) {
        this.viewSession = v;
        this.plugin.settings.sessionId = v;
        this.attachmentManager?.clear();
        void this.plugin.saveSettings(false);
        this.loadHistoryForSession(v);
      }
      this.updateSessionBtnStates();
    });

    this.pinBtn = this.contextBar.createEl("button", {
      cls: "opencode-icon-btn",
      attr: {
        type: "button",
        title: this.plugin.t("Pin/Unpin session"),
        "aria-label": this.plugin.t("Pin/Unpin session"),
      },
    });
    setIcon(this.pinBtn, "pin");
    this.pinBtn.addEventListener("click", () => this.togglePin());

    this.renameBtn = this.contextBar.createEl("button", {
      cls: "opencode-icon-btn",
      attr: {
        type: "button",
        title: this.plugin.t("Rename session"),
        "aria-label": this.plugin.t("Rename session"),
      },
    });
    setIcon(this.renameBtn, "pencil");
    this.renameBtn.addEventListener("click", () =>
      this.renameCurrentSession()
    );

    this.deleteBtn = this.contextBar.createEl("button", {
      cls: "opencode-icon-btn",
      attr: {
        type: "button",
        title: this.plugin.t("Delete session"),
        "aria-label": this.plugin.t("Delete session"),
      },
    });
    setIcon(this.deleteBtn, "trash");
    this.deleteBtn.addEventListener("click", () =>
      this.deleteCurrentSession()
    );

    const statsBtn = this.contextBar.createEl("button", {
      cls: "opencode-icon-btn",
      attr: {
        type: "button",
        title: this.plugin.t("Token and cost statistics"),
        "aria-label": this.plugin.t("Token and cost statistics"),
      },
    });
    setIcon(statsBtn, "bar-chart-3");
    statsBtn.addEventListener("click", () =>
      new StatsModal(this.app, this.plugin, this.sessionEngine()).open()
    );

    this.autoApproveBtn = this.contextBar.createEl("button", {
      cls: "opencode-icon-btn",
      attr: { type: "button" },
    });
    this.autoApproveBtn.addEventListener("click", () =>
      this.toggleAutoApprove()
    );
    this.updateAutoApproveBtn();

    const attachBtn = this.contextBar.createEl("button", {
      cls: "opencode-add-note-btn",
      attr: {
        type: "button",
        "aria-label": this.plugin.t("Attach file"),
      },
    });
    const attachIcon = attachBtn.createSpan({ cls: "opencode-btn-icon" });
    setIcon(attachIcon, "paperclip");
    attachBtn.createSpan({ text: this.plugin.t("Attach file") });
    attachBtn.addEventListener("click", () =>
      this.attachmentManager.openFilePicker()
    );

    const add = this.contextBar.createEl("button", {
      cls: "opencode-add-note-btn",
    });
    const addIcon = add.createSpan({ cls: "opencode-btn-icon" });
    setIcon(addIcon, "file-plus");
    add.createSpan({ text: this.plugin.t("Current note") });
    add.addEventListener("click", () => this.attachCurrentNote());

    this.updateContextBar();
  }

  private togglePin(): void {
    const id = this.viewSession;
    if (!id) {
      new Notice(this.plugin.t("Select a session to pin."));
      return;
    }
    const pinned = this.plugin.settings.pinned ?? [];
    const idx = pinned.indexOf(id);
    if (idx >= 0) pinned.splice(idx, 1);
    else pinned.push(id);
    this.plugin.settings.pinned = pinned;
    void this.plugin.saveSettings(false);
    void this.populateSessionSelect();
    const msg =
      idx >= 0
        ? this.plugin.t("Session unpinned.")
        : this.plugin.t("Session pinned.");
    new Notice(msg);
  }

  private renameCurrentSession(): void {
    const id = this.viewSession;
    if (!id) {
      new Notice(this.plugin.t("Select a session to rename."));
      return;
    }
    const current = this.sessionSelect.selectedOptions[0]?.textContent ?? id;
    new RenameModal(this.app, this.plugin, current, (newTitle) => {
      void (async () => {
        if (!this.plugin.settings.sessionTitles) {
          this.plugin.settings.sessionTitles = {};
        }
        this.plugin.settings.sessionTitles[id] = newTitle;
        try {
          await this.getRunner().renameSession(id, newTitle);
        } catch (e) {
          console.debug("[vault-agents] remote renameSession failed:", redact(e));
        }
        await this.plugin.saveSettings(false);
        invalidateSessionListCache(this.plugin, this.sessionEngine());
        void this.populateSessionSelect();
        new Notice(this.plugin.t("Session renamed."));
      })();
    }).open();
  }

  private deleteCurrentSession(): void {
    const id = this.viewSession;
    if (!id) {
      new Notice(this.plugin.t("Select a session to delete."));
      return;
    }
    const title = this.sessionSelect.selectedOptions[0]?.textContent ?? id;
    const confirmTpl = this.plugin.t(
      'Do you want to delete the session "$1"? ' +
        "The history saved in Obsidian will also be removed."
    );
    new ConfirmModal(
      this.app,
      this.plugin,
      this.plugin.t("Delete session"),
      confirmTpl.replace("$1", title),
      this.plugin.t("Delete"),
      () => {
        const runner = this.getRunner();
        void (async () => {
          try {
            await runner.deleteSession(id);
          } catch (e) {
            new Notice(
              `${this.plugin.t("Error:")} ${redact((e as Error).message)}`
            );
          }
          await this.plugin.deleteHistory(id);
          const pinned = this.plugin.settings.pinned ?? [];
          const pi = pinned.indexOf(id);
          if (pi >= 0) pinned.splice(pi, 1);
          this.plugin.settings.pinned = pinned;
          if (this.plugin.settings.sessionEngines) {
            delete this.plugin.settings.sessionEngines[id];
          }
          if (this.plugin.settings.sessionTitles) {
            delete this.plugin.settings.sessionTitles[id];
          }
          if (this.viewSession === id) {
            this.viewSession = "";
            this.plugin.settings.sessionId = "";
          }
          await this.plugin.saveSettings(false);
          invalidateSessionListCache(this.plugin, runner.id);
          await this.populateSessionSelect();
          this.loadHistoryForSession(this.viewSession);
          new Notice(this.plugin.t("Session deleted."));
        })();
      }
    ).open();
  }

  private updateContextBar(): void {
    if (this.context) {
      this.contextLabelEl.setText(
        `${this.plugin.t("Context:")} ${this.context.label}`
      );
      this.contextLabelEl.show();
      this.contextClearBtn.removeClass("hidden");
    } else {
      this.contextLabelEl.setText("");
      this.contextLabelEl.hide();
      this.contextClearBtn.addClass("hidden");
    }
  }

  refreshSettings(): void {
    this.updateAutoApproveBtn();
    this.updateModelBtn();
    this.updateStatsBar();
    this.activeBubble?.setShowThinking(this.plugin.settings.showThinking);
    const engine = this.sessionEngine();
    const key = `${engine}\0${this.activeModelFor(engine)}`;
    if (key !== this.lastEngineModelKey) {
      this.lastEngineModelKey = key;
      this.contextLimit = 0;
      if (this.viewSession) {
        void this.refreshContext();
      } else if (this.isShowingWelcomeOnly()) {
        this.loadHistoryForSession("");
      }
    }
  }

  private updateAutoApproveBtn(): void {
    if (!this.autoApproveBtn) return;
    const on = this.plugin.settings.autoApprove;
    this.autoApproveBtn.empty();
    setIcon(this.autoApproveBtn, on ? "shield-check" : "shield-off");
    this.autoApproveBtn.toggleClass("is-active", on);
    const title = on
      ? this.plugin.t(
          "Auto-approve On: the agent can run tools and edit files " +
            "without asking"
        )
      : this.plugin.t(
          "Auto-approve Off: the agent may stop when a tool needs " +
            "permission"
        );
    this.autoApproveBtn.setAttribute("title", title);
    this.autoApproveBtn.setAttribute("aria-label", title);
    this.autoApproveBtn.setAttribute("aria-pressed", String(on));
  }

  private async setAutoApprove(value: boolean): Promise<void> {
    this.plugin.settings.autoApprove = value;
    await this.plugin.saveSettings();
    this.updateAutoApproveBtn();
    new Notice(
      value
        ? this.plugin.t("Auto-approve enabled.")
        : this.plugin.t("Auto-approve disabled.")
    );
  }

  private toggleAutoApprove(): void {
    if (this.plugin.settings.autoApprove) {
      void this.setAutoApprove(false);
      return;
    }
    this.confirmEnableAutoApprove();
  }

  private confirmEnableAutoApprove(onEnabled?: () => void): void {
    confirmAutoApproveModal(this.app, this.plugin, () => {
      void this.setAutoApprove(true).then(() => onEnabled?.());
    });
  }

  private renderPermissionError(detail: string): void {
    const message =
      redact(detail.trim()) ||
      this.plugin.t(
        "The agent stopped because it needs permission to continue."
      );
    renderPermissionBubble(
      this.messagesEl,
      message,
      (s) => this.plugin.t(s),
      () => this.confirmEnableAutoApprove(() => this.retryLastRun()),
      () => this.retryLastRun(),
      (text) => this.copyText(text)
    );
    this.scrollToBottom();
  }

  private retryLastRun(): void {
    if (this.running || !this.lastRun) return;
    const { prompt, fileAttachments } = this.lastRun;
    this.doRun(prompt, [...fileAttachments]);
  }

  private async populateSessionSelect(force = false): Promise<void> {
    if (!this.sessionSelect || this.closed) return;
    const seq = ++this.populateSeq;
    let displayed: Awaited<ReturnType<typeof fetchDisplayedSessions>> = [];
    try {
      displayed = await fetchDisplayedSessions(
        this.plugin,
        this.viewSession,
        this.sessionEngine(),
        { force }
      );
    } catch {
      // Keep only "New session"
    }
    if (seq !== this.populateSeq || this.closed || !this.sessionSelect) return;

    const sel = this.sessionSelect;
    sel.empty();
    const newOpt = sel.createEl("option");
    newOpt.value = "";
    newOpt.textContent = "＋ " + this.plugin.t("New session");

    const pinnedSet = new Set(this.plugin.settings.pinned ?? []);
    for (const s of displayed) {
      const o = sel.createEl("option");
      o.value = s.id;
      const title = s.title || s.id;
      const mark = pinnedSet.has(s.id) ? "● " : "";
      const short = title.length > 40 ? title.slice(0, 37) + "…" : title;
      o.textContent = mark + short;
      o.title = title;
    }

    sel.value = this.viewSession || "";
    this.updateSessionBtnStates();
  }

  private updateSessionBtnStates(): void {
    const hasSession = !!this.viewSession;
    const sessionMode = this.getRunner().descriptor.supportsSessions;
    const supportsSessions = sessionMode !== "none";
    this.renameBtn.disabled = !hasSession || !supportsSessions;
    this.deleteBtn.disabled = !hasSession || !supportsSessions;
    this.pinBtn.disabled = !hasSession || !supportsSessions;
    const pinnedList = this.plugin.settings.pinned ?? [];
    const pinned = pinnedList.includes(this.viewSession);
    this.pinBtn.toggleClass("is-active", pinned);
  }

  private buildStatsBar(container: HTMLElement): void {
    this.statsBar = container.createDiv({ cls: "opencode-stats-bar" });
    const ctx = this.statsBar.createSpan({ cls: "opencode-context" });
    const track = ctx.createSpan({ cls: "opencode-context-track" });
    this.contextFillEl = track.createSpan({ cls: "opencode-context-fill" });
    this.contextEl = ctx.createSpan({ cls: "opencode-context-text" });
    this.updateContextUsage();
    this.updateStatsBar();
  }

  private updateStatsBar(): void {
    if (!this.statsBar) return;
    const existing = this.statsBar.querySelector(".opencode-stats-text");
    if (existing) existing.remove();
    this.statsBar.createSpan({
      text: this.fmtTokens(
        this.stats.total,
        this.stats.input,
        this.stats.output,
        this.stats.cost,
        this.sessionEngine()
      ),
      cls: "opencode-stats-text",
    });
  }

  private updateContextUsage(): void {
    if (!this.contextEl) return;
    const used = this.contextUsed;
    const limit = this.contextLimit;
    if (!limit) {
      this.contextEl.setText(this.plugin.t("Context:") + " -");
      this.contextFillEl.style.width = "0%";
      return;
    }
    const pct = Math.min(100, Math.round((used / limit) * 100));
    this.contextFillEl.style.width = pct + "%";
    const usedK = Math.round(used / 1000);
    const limitK = Math.round(limit / 1000);
    this.contextEl.setText(
      `${this.plugin.t("Context:")} ${pct}% (${usedK}K / ${limitK}K)`
    );
  }

  private async refreshContext(): Promise<void> {
    const sid = this.viewSession;
    const seq = ++this.contextSeq;
    const isStale = () =>
      seq !== this.contextSeq || this.closed || this.viewSession !== sid;
    if (!sid) {
      this.contextUsed = 0;
      this.contextLimit = 0;
      this.updateContextUsage();
      return;
    }
    try {
      const runner = this.getRunner();
      const tokens = await runner.getSessionTokens(sid);
      if (isStale()) return;
      this.contextBaseInput = tokens.input;
      this.contextUsed = tokens.input;
      if (
        typeof tokens.totalTokens === "number" &&
        tokens.totalTokens > this.stats.total
      ) {
        this.stats.input = tokens.totalInput ?? this.stats.input;
        this.stats.output = tokens.totalOutput ?? this.stats.output;
        this.stats.total = tokens.totalTokens;
        if (typeof tokens.totalCost === "number" && tokens.totalCost > 0) {
          this.stats.cost = tokens.totalCost;
        }
        this.updateStatsBar();
      }
      if (!this.contextLimit) {
        const activeMod = this.activeModelFor(runner.id);
        const limit = await runner.getModelContextLimit(activeMod);
        if (isStale()) return;
        this.contextLimit = limit;
      }
    } catch (e) {
      console.error("[vault-agents] refreshContext error:", redact(e));
    }
    if (!isStale()) this.updateContextUsage();
  }

  private addStats(info: FinishInfo): void {
    if (info.tokens) {
      const input = info.tokens.input ?? 0;
      const output = info.tokens.output ?? 0;
      const reasoning = info.tokens.reasoning ?? 0;
      const total = input + output + reasoning;
      this.stats.input += input;
      this.stats.output += output;
      this.stats.total += total;
    }
    this.stats.cost += info.cost ?? 0;
    this.updateStatsBar();
  }

  private resetStats(): void {
    this.stats = { input: 0, output: 0, total: 0, cost: 0 };
    this.updateStatsBar();
  }

  private async attachCurrentNote(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice(this.plugin.t("No active note"));
      return;
    }
    const content = await this.app.vault.cachedRead(file);
    this.context = { label: file.path, content };
    this.updateContextBar();
    new Notice(this.plugin.t("Note added to context."));
  }

  private buildInputArea(container: HTMLElement): void {
    const inputArea = container.createDiv({ cls: "opencode-input-area" });

    const placeholderKey =
      "Type a message for the agent... " +
      "(Enter to send, Shift+Enter for a new line)";
    this.inputEl = inputArea.createEl("textarea", {
      cls: "opencode-input",
      attr: {
        placeholder: this.plugin.t(placeholderKey),
      },
    });

    this.suggestPopup = new SuggestPopup(
      inputArea,
      this.inputEl,
      this.app,
      this.plugin,
      {
        onOpenAgentList: () => this.openAgentList(),
        onOpenModelList: () => void this.openModelList(),
        onStartNewSession: () => this.startNewSession(),
        onAttachCurrentNote: () => void this.attachCurrentNote(),
        onOpenFilePicker: () => this.attachmentManager.openFilePicker(),
        onOpenStats: () =>
          new StatsModal(this.app, this.plugin, this.sessionEngine()).open(),
        onTogglePin: () => this.togglePin(),
        onRenameSession: () => this.renameCurrentSession(),
        onAddAttachment: (path) => this.attachmentManager.addAttachment(path),
      }
    );

    this.inputEl.addEventListener("keydown", (e) => {
      if (this.suggestPopup.handleKeydown(e)) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void this.send();
      }
    });
    this.inputEl.addEventListener("input", () => {
      this.autoResizeInput();
      this.suggestPopup.onInputChange();
    });

    const buttons = inputArea.createDiv({ cls: "opencode-buttons" });

    const selectorGroup = buttons.createDiv({
      cls: "opencode-selector-group",
    });

    this.agentBtn = selectorGroup.createEl("button", {
      cls: "opencode-agent-btn",
      attr: { type: "button" },
    });
    this.agentBtn.addEventListener("click", () => this.openAgentList());

    this.modelBtn = selectorGroup.createEl("button", {
      cls: "opencode-model-btn",
      attr: { type: "button" },
    });
    this.modelBtn.addEventListener("click", () => this.openModelList());

    this.effortBtn = selectorGroup.createEl("button", {
      cls: "opencode-effort-btn hidden",
      attr: { type: "button", "aria-haspopup": "menu" },
    });
    this.effortBtn.addEventListener("click", (e) => this.openEffortMenu(e));

    this.updateModelBtn();

    buttons.createSpan({ cls: "opencode-buttons-spacer" });

    this.sendBtn = buttons.createEl("button", {
      cls: "opencode-send-btn",
      attr: { type: "button", "aria-label": this.plugin.t("Send") },
    });
    const sendIcon = this.sendBtn.createSpan({ cls: "opencode-btn-icon" });
    setIcon(sendIcon, "send");
    this.sendBtn.createSpan({ text: this.plugin.t("Send") });
    this.sendBtn.addEventListener("click", () => void this.send());

    this.stopBtn = buttons.createEl("button", {
      cls: "opencode-stop-btn",
      attr: { type: "button", "aria-label": this.plugin.t("Stop") },
    });
    const stopIcon = this.stopBtn.createSpan({ cls: "opencode-btn-icon" });
    setIcon(stopIcon, "square");
    this.stopBtn.createSpan({ text: this.plugin.t("Stop") });
    this.stopBtn.addClass("hidden");
    this.stopBtn.addEventListener("click", () => {
      this.stoppedByUser = true;
      this.currentProc?.abort();
      if (this.stopFallbackTimer !== null) {
        clearTimeout(this.stopFallbackTimer);
      }
      this.stopFallbackTimer = window.setTimeout(() => {
        this.stopFallbackTimer = null;
        if (!this.running) return;
        this.runSeq++;
        this.currentProc?.abort();
        this.currentProc = null;
        this.running = false;
        this.pendingUser = null;
        if (this.activityTimer !== null) {
          clearInterval(this.activityTimer);
          this.activityTimer = null;
        }
        this.activeBubble?.finalize();
        this.setRunningUI(false);
        const queued = this.pendingQueuedAnswer;
        this.pendingQueuedAnswer = null;
        if (queued) void this.dispatchPrompt(queued);
      }, 3000);
    });
  }

  private updateModelBtn(): void {
    const engine = this.sessionEngine();
    const provider = this.plugin.registry.get(engine);
    const shortName = provider?.descriptor.shortName || engine;
    const cfg = this.plugin.getEngineConfig(engine);
    const catalog = provider
      ? this.plugin.getCatalogSnapshot(provider).entries
      : [];
    const activeState = resolveActiveModelState(
      engine,
      cfg,
      provider?.descriptor.defaultModel || "",
      catalog,
      provider?.descriptor.effortConfig
    );

    if (this.agentBtn) {
      this.agentBtn.empty();
      const iconEl = this.agentBtn.createSpan({ cls: "opencode-chip-icon" });
      renderAgentIcon(iconEl, provider?.descriptor.icon || "bot");
      this.agentBtn.createSpan({
        text: this.plugin.t(shortName),
        cls: "opencode-chip-text",
      });
      const chevEl = this.agentBtn.createSpan({ cls: "opencode-chip-chevron" });
      setIcon(chevEl, "chevron-down");
      const agentTitle = `${this.plugin.t("AI Engine")}: ${this.engineLabel(engine)}`;
      this.agentBtn.setAttribute("title", agentTitle);
      this.agentBtn.setAttribute("aria-label", agentTitle);
    }

    if (this.modelBtn) {
      this.modelBtn.empty();
      const iconEl = this.modelBtn.createSpan({ cls: "opencode-chip-icon" });
      const isOrch = /orchestrator/i.test(activeState.baseId);
      setIcon(iconEl, isOrch ? "git-fork" : "cpu");

      if (activeState.vendor) {
        this.modelBtn.createSpan({
          text: activeState.vendor,
          cls: "opencode-chip-vendor",
        });
      }

      const rawLabel = activeState.displayLabel || this.plugin.t("Default");
      const display =
        rawLabel.length > 26 ? rawLabel.slice(0, 24) + "…" : rawLabel;
      this.modelBtn.createSpan({
        text: display,
        cls: "opencode-chip-text",
      });

      const chevEl = this.modelBtn.createSpan({ cls: "opencode-chip-chevron" });
      setIcon(chevEl, "chevron-down");
      const modelTitle = `${this.plugin.t("Model")}: ${activeState.rawModelId || this.plugin.t("(CLI default)")}`;
      this.modelBtn.setAttribute("title", modelTitle);
      this.modelBtn.setAttribute("aria-label", modelTitle);
    }

    if (this.effortBtn) {
      this.effortBtn.empty();
      if (!activeState.supportsEffort) {
        this.effortBtn.addClass("hidden");
      } else {
        this.effortBtn.removeClass("hidden");
        const iconEl = this.effortBtn.createSpan({ cls: "opencode-chip-icon" });
        setIcon(iconEl, "gauge");
        const effLabel = formatEffortLabel(activeState.effort, (s) =>
          this.plugin.t(s)
        );
        this.effortBtn.createSpan({
          text: effLabel,
          cls: "opencode-chip-text",
        });
        const chevEl = this.effortBtn.createSpan({
          cls: "opencode-chip-chevron",
        });
        setIcon(chevEl, "chevron-down");
        const effTitle = `${this.plugin.t("Effort")}: ${effLabel}`;
        this.effortBtn.setAttribute("title", effTitle);
        this.effortBtn.setAttribute("aria-label", effTitle);
      }
    }
  }

  private openEffortMenu(ev: MouseEvent): void {
    const engine = this.sessionEngine();
    const provider = this.plugin.registry.resolveProvider(engine);
    const cfg = this.plugin.getEngineConfig(engine);
    const catalog = this.plugin.getCatalogSnapshot(provider).entries;
    const state = resolveActiveModelState(
      engine,
      cfg,
      provider.descriptor.defaultModel,
      catalog,
      provider.descriptor.effortConfig
    );
    if (!state.supportsEffort) return;

    const t = (s: string) => this.plugin.t(s);
    const menu = new Menu();

    const applyAndSave = (effortValue: string) => {
      applyEffortChoice(
        engine,
        cfg,
        provider.descriptor.defaultModel,
        effortValue,
        catalog,
        provider.descriptor.effortConfig
      );
      void this.plugin.saveSettings();
      this.updateModelBtn();
      this.updateStatsBar();
      const label = formatEffortLabel(effortValue, t);
      new Notice(`${t("Effort set:")} ${label}`);
    };

    if (state.allowDefaultEffort) {
      menu.addItem((item) =>
        item
          .setTitle(t("Default"))
          .setChecked(state.effort === "")
          .onClick(() => applyAndSave(""))
      );
    }

    for (const level of state.availableEfforts) {
      menu.addItem((item) =>
        item
          .setTitle(formatEffortLabel(level, t))
          .setChecked(state.effort.toLowerCase() === level.toLowerCase())
          .onClick(() => applyAndSave(level))
      );
    }

    const rect = this.effortBtn.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      menu.showAtPosition({ x: rect.left, y: rect.top });
    } else {
      menu.showAtMouseEvent(ev);
    }
  }

  private openAgentList(): void {
    if (this.running || this.dispatching) {
      new Notice(this.plugin.t("There is already a request in progress."));
      return;
    }
    const activeEngine = this.sessionEngine();
    const providers = this.plugin.registry.getAll();
    const items: AgentItem[] = providers.map((p) => {
      const cfg = this.plugin.getEngineConfig(p.id);
      const installed = p.isAvailable ? p.isAvailable() : true;
      return {
        id: p.id,
        shortName: this.plugin.t(p.descriptor.shortName),
        displayName: this.plugin.t(p.descriptor.displayName),
        icon: p.descriptor.icon || "bot",
        binary: cfg.binary || p.descriptor.defaultBinary,
        activeModel: cfg.model || p.descriptor.defaultModel || "",
        installed,
        isActive: p.id === activeEngine,
      };
    });

    new AgentSuggestModal(this.app, this.plugin, items, (item) => {
      const engineChanged = item.id !== activeEngine;
      this.plugin.settings.engine = item.id;
      if (engineChanged) {
        if (this.viewSession) {
          this.viewSession = "";
          this.plugin.settings.sessionId = "";
          if (this.sessionSelect) this.sessionSelect.value = "";
          this.updateSessionBtnStates();
        }
        this.loadHistoryForSession("");
        void this.plugin.saveSettings();
        void this.populateSessionSelect();
        this.warmActiveModelCatalog();
      } else {
        void this.plugin.saveSettings();
        this.updateModelBtn();
        this.updateStatsBar();
        this.contextLimit = 0;
        void this.refreshContext();
      }
      new Notice(
        `${this.plugin.t("AI Engine")}: ${item.shortName} (${item.activeModel || this.plugin.t("default")})`
      );
    }).open();
  }

  private openModelList(): void {
    const activeEngine = this.sessionEngine();
    const provider = this.plugin.registry.resolveProvider(activeEngine);

    openProviderModelPicker(this.app, this.plugin, provider, (item) => {
      const cfg = this.plugin.getEngineConfig(activeEngine);
      const entry = item.entry ?? {
        id: item.id,
        label: item.label || item.id,
        efforts: item.efforts,
        contextLimit: item.contextLimit,
      };
      const applied = applyBaseModelChoice(
        activeEngine,
        cfg,
        entry,
        provider.descriptor.effortConfig
      );
      if (this.viewSession) {
        if (!this.plugin.settings.sessionEngines) {
          this.plugin.settings.sessionEngines = {};
        }
        this.plugin.settings.sessionEngines[this.viewSession] = activeEngine;
      }
      void this.plugin.saveSettings();
      this.updateModelBtn();
      this.updateStatsBar();
      this.contextLimit = 0;
      void this.refreshContext();
      const shownModel = item.label || item.id;
      const effSuffix = applied.effort
        ? ` · ${formatEffortLabel(applied.effort, (s) => this.plugin.t(s))}`
        : "";
      const setPrefix = this.plugin.t("Model set:");
      new Notice(`${setPrefix} ${shownModel}${effSuffix}`);
    });
  }

  continueInNewSession(): void {
    if (this.running) {
      new Notice(this.plugin.t("There is already a request in progress."));
      return;
    }
    const oldSession = this.viewSession;
    if (!oldSession) {
      new Notice(this.plugin.t("Select first the session to summarize."));
      return;
    }

    const bubble = this.addAssistantMessage();
    bubble.status.setText(this.plugin.t("Generating session summary..."));

    this.running = true;
    this.hadStreamError = false;
    this.stoppedByUser = false;
    this.setRunningUI(true);

    const promptText = this.plugin.t(
      "Summarize in detail this conversation: goals, decisions made, " +
        "work done, current state and next steps. Write the summary so " +
        "the work can continue in a new session without losing context."
    );

    const mySeq = ++this.runSeq;
    const isCurrent = () => this.runSeq === mySeq;
    const runner = this.getRunner();
    const proc = runner.runStream(
      {
        prompt: promptText,
        fileAttachments: [],
        sessionId: oldSession,
      },
      {
        onSession: (id) => {
          if (!isCurrent()) return;
          this.viewSession = id;
          this.plugin.settings.sessionId = id;
          if (!this.plugin.settings.sessionEngines) {
            this.plugin.settings.sessionEngines = {};
          }
          this.plugin.settings.sessionEngines[id] = runner.id;
          void this.plugin.saveSettings(false);
        },
        onActivity: (activity) => {
          if (isCurrent()) bubble.setActivity(activity);
        },
        onText: (text) => {
          if (isCurrent()) bubble.setText(text);
        },
        onReasoning: (text) => {
          if (isCurrent()) bubble.setReasoning(text);
        },
        onStep: (step) => {
          if (isCurrent()) bubble.addStep(step);
        },
        onQuestion: (questions) => {
          if (isCurrent()) bubble.addQuestions(questions);
        },
        onFinish: (info) => {
          if (isCurrent()) bubble.setFinish(info);
        },
        onError: (err) => {
          if (!isCurrent()) return;
          this.hadStreamError = true;
          this.addErrorBubble(err);
        },
        onRaw: (line) => {
          if (isCurrent()) this.lastStderr = line;
        },
        onDone: (code) => {
          if (this.stopFallbackTimer !== null) {
            clearTimeout(this.stopFallbackTimer);
            this.stopFallbackTimer = null;
          }
          bubble.finalize();
          if (!isCurrent()) return;
          if (this.currentProc === proc) this.currentProc = null;
          this.running = false;
          this.setRunningUI(false);
          const summary = bubble.getSnapshot().text.trim();
          const failed = (code !== 0 && !summary) || this.hadStreamError;
          if (failed && !this.stoppedByUser) {
            if (!this.hadStreamError) {
              const detail = this.lastStderr
                .trim()
                .replace(/\s+/g, " ")
                .slice(0, 300);
              const failMsg = this.plugin.t(
                "The session summary could not be generated."
              );
              const base = `${failMsg} (${code}).`;
              this.addErrorBubble(detail ? `${base} ${detail}` : base);
            }
            const limitNotice = this.plugin.t(
              "Session at the limit: new session created " +
                "with the recent history."
            );
            this.finishContinuation(
              this.buildLocalContinuation(oldSession),
              limitNotice
            );
            return;
          }
          const sumHeader = this.plugin.t(
            "[SUMMARY OF THE PREVIOUS SESSION]"
          );
          const contFooter = this.plugin.t("Continue the work from here.");
          const prompt = summary
            ? [sumHeader, summary, "---", contFooter].join("\n\n")
            : this.plugin.t("Continue the work from the previous session.");
          const okNotice = this.plugin.t(
            "New session created with the summary of the previous one."
          );
          this.finishContinuation(prompt, okNotice);
        },
      }
    );
    this.currentProc = proc;
  }

  private autoResizeInput(): void {
    if (!this.inputEl) return;
    this.inputEl.style.height = "auto";
    const next = Math.min(180, Math.max(64, this.inputEl.scrollHeight));
    this.inputEl.style.height = `${next}px`;
  }

  private finishContinuation(prompt: string, notice: string): void {
    this.viewSession = "";
    this.plugin.settings.sessionId = "";
    void this.plugin.saveSettings(false);
    void this.populateSessionSelect();
    this.loadHistoryForSession("");
    this.inputEl.value = prompt;
    this.autoResizeInput();
    this.inputEl.focus();
    new Notice(notice);
  }

  private buildLocalContinuation(sessionId: string): string {
    return buildLocalContinuationPrompt(
      this.plugin,
      sessionId,
      this.assistantLabel()
    );
  }

  private isShowingWelcomeOnly(): boolean {
    return (
      Boolean(this.messagesEl) &&
      this.messagesEl.children.length === 1 &&
      Boolean(
        this.messagesEl.firstElementChild?.classList.contains(
          "opencode-welcome"
        )
      )
    );
  }

  private addWelcome(): void {
    const row = this.messagesEl.createDiv({
      cls: "opencode-message opencode-message--assistant opencode-welcome",
    });
    const text = this.plugin.t(
      "Hi! I am Vault Agents, connecting AI agents directly to your " +
        "notes. Write a message below. Try the commands: / for commands, " +
        "@ to attach a file, ! for quick actions."
    );
    metaWithCopy(
      row,
      this.assistantLabel(),
      () => text,
      (t) => this.copyText(t),
      this.plugin.t("Copy text"),
      this.assistantIcon()
    );
    row.createDiv({ text, cls: "opencode-bubble" });
  }

  private async send(): Promise<void> {
    const raw = this.inputEl.value.trim();
    if (!raw || this.running || this.dispatching) return;
    this.inputEl.value = "";
    this.autoResizeInput();
    await this.dispatchPrompt(raw);
  }

  private async dispatchPrompt(rawText: string): Promise<void> {
    const raw = rawText.trim();
    if (!raw || this.running || this.dispatching) return;

    if (!this.plugin.settings.autoApprove && !this.autoApproveHintShown) {
      this.autoApproveHintShown = true;
      new Notice(
        this.plugin.t(
          "Auto-approve is off: the agent may stop when it needs to edit " +
            "files or run commands. Enable it from the shield icon or in " +
            "Settings."
        )
      );
    }

    let prompt = raw;
    const ctxLabel = this.context?.label;
    if (this.context) {
      const header = `[CONTEXT FROM OBSIDIAN - ${this.context.label}]`;
      prompt = `${header}\n${this.context.content}\n\n---\n\n` + raw;
      this.context = null;
      this.updateContextBar();
    }

    this.addUserMessage(raw, ctxLabel);

    this.pendingUser = { text: raw, contextLabel: ctxLabel };
    const currentSession = this.viewSession;
    if (currentSession) {
      void this.plugin.appendHistory(currentSession, {
        role: "user",
        text: raw,
        contextLabel: ctxLabel,
      });
      this.pendingUser = null;
    }

    this.dispatching = true;
    if (this.sendBtn) this.sendBtn.disabled = true;
    if (this.inputEl) this.inputEl.disabled = true;
    try {
      const filePaths = await this.attachmentManager.prepareAttachments(
        this.getRunner()
      );
      if (this.closed) {
        this.dispatching = false;
        return;
      }
      this.attachmentManager.clear();
      this.dispatching = false;
      if (this.sendBtn) this.sendBtn.disabled = false;
      this.doRun(prompt, filePaths);
    } catch (e) {
      this.dispatching = false;
      if (this.sendBtn) this.sendBtn.disabled = false;
      if (this.inputEl && !this.running) this.inputEl.disabled = false;
      new Notice(`${this.plugin.t("Error:")} ${redact((e as Error).message)}`);
    }
  }

  private doRun(prompt: string, fileAttachments: string[]): void {
    this.lastRun = { prompt, fileAttachments: [...fileAttachments] };
    const bubble = this.addAssistantMessage();
    let currentActivity = this.plugin.t("Connecting to agent...");
    bubble.setActivity(currentActivity);

    this.running = true;
    this.hadStreamError = false;
    this.stoppedByUser = false;
    this.lastStderr = "";
    this.contextRunInput = 0;
    this.setRunningUI(true);

    let lastEventTime = Date.now();
    let hasQuestion = false;
    let awaitingPermissionCount = 0;
    if (this.activityTimer !== null) clearInterval(this.activityTimer);
    this.activityTimer = window.setInterval(() => {
      if (!this.running) {
        if (this.activityTimer !== null) {
          clearInterval(this.activityTimer);
          this.activityTimer = null;
        }
        return;
      }
      if (awaitingPermissionCount > 0) {
        return;
      }
      const idleSec = Math.floor((Date.now() - lastEventTime) / 1000);
      const agoLabel = substitute(
        this.plugin.t("last update $1s ago"),
        idleSec
      );
      if (idleSec >= 20) {
        const stuck = this.plugin.t("Possibly stuck");
        bubble.setActivity(`${currentActivity} · ${agoLabel} (${stuck})`, true);
      } else if (idleSec >= 6) {
        bubble.setActivity(`${currentActivity} · ${agoLabel}`);
      }
    }, 2000);

    const mySeq = ++this.runSeq;
    const isCurrent = () => this.runSeq === mySeq;
    const runner = this.getRunner();
    const proc = runner.runStream(
      {
        prompt,
        fileAttachments,
        sessionId: this.viewSession,
      },
      {
        onSession: (id) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          const prev = this.viewSession;
          if (prev !== id) {
            this.viewSession = id;
            this.plugin.settings.sessionId = id;
            if (!this.plugin.settings.sessionEngines) {
              this.plugin.settings.sessionEngines = {};
            }
            this.plugin.settings.sessionEngines[id] = runner.id;
            void this.plugin.saveSettings(false);
            invalidateSessionListCache(this.plugin, runner.id);
            void this.populateSessionSelect();
          }
          if (this.pendingUser) {
            void this.plugin.appendHistory(id, {
              role: "user",
              text: this.pendingUser.text,
              contextLabel: this.pendingUser.contextLabel,
            });
            this.pendingUser = null;
          }
        },
        onActivity: (activity) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          currentActivity = activity;
          bubble.setActivity(activity);
        },
        onText: (text) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          currentActivity = this.plugin.t("Writing response...");
          bubble.setActivity(currentActivity);
          bubble.setText(text);
        },
        onReasoning: (text) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          currentActivity = this.plugin.t("Thinking...");
          bubble.setActivity(currentActivity);
          bubble.setReasoning(text);
        },
        onStep: (step) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          bubble.addStep(step);
        },
        onQuestion: (questions) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          hasQuestion = true;
          currentActivity = this.plugin.t("Waiting for your answer...");
          bubble.setActivity(currentActivity);
          bubble.addQuestions(questions);
        },
        onPermissionRequest: (permReq) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          awaitingPermissionCount++;
          currentActivity = this.plugin.t("Waiting for permission...");
          bubble.setActivity(currentActivity, true);
          bubble.addPermissionRequest(permReq, () => {
            awaitingPermissionCount = Math.max(0, awaitingPermissionCount - 1);
            lastEventTime = Date.now();
          });
          this.scrollToBottom();
        },
        onContextUsage: (used, limit) => {
          if (!isCurrent()) return;
          if (limit > 0) this.contextLimit = limit;
          if (used > 0) {
            this.contextRunInput = used;
            this.contextUsed = Math.max(this.contextBaseInput, used);
          }
          this.updateContextUsage();
        },
        onFinish: (info) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          bubble.setFinish(info);
          this.addStats(info);
          if (info.tokens) {
            const stepContextTokens =
              (info.tokens.input ?? 0) +
              (info.tokens.cache?.read ?? 0) +
              (info.tokens.cache?.write ?? 0);
            if (stepContextTokens > 0) {
              this.contextRunInput = stepContextTokens;
              this.contextUsed = Math.max(
                this.contextBaseInput,
                this.contextRunInput
              );
              this.updateContextUsage();
            }
          }
        },
        onError: (err) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          this.hadStreamError = true;
          this.handleStreamError(err);
        },
        onRaw: (line) => {
          if (!isCurrent()) return;
          this.lastStderr = line;
        },
        onDone: (code) => {
          if (this.stopFallbackTimer !== null) {
            clearTimeout(this.stopFallbackTimer);
            this.stopFallbackTimer = null;
          }
          if (this.activityTimer !== null) {
            clearInterval(this.activityTimer);
            this.activityTimer = null;
          }
          bubble.finalize();
          if (!isCurrent()) return;
          if (this.currentProc === proc) this.currentProc = null;

          this.running = false;
          this.setRunningUI(false);

          const snap = bubble.getSnapshot();
          const hasResponse = Boolean(snap.text.trim()) || hasQuestion;
          const currentSession = this.viewSession;
          if (currentSession && snap.text.trim()) {
            void this.plugin.appendHistory(currentSession, {
              role: "assistant",
              text: snap.text,
              reasoning: snap.reasoning || undefined,
              tokens: snap.tokens,
              cost: snap.cost,
            });
          }

          const failed = (code !== 0 && !hasResponse) || this.hadStreamError;
          if (failed && !this.stoppedByUser) {
            this.handleProcessFailure(code);
          }
          const wasStoppedByUser = this.stoppedByUser;
          this.stoppedByUser = false;
          this.pendingUser = null;
          invalidateSessionListCache(this.plugin, runner.id);
          void this.populateSessionSelect();

          const queued = this.pendingQueuedAnswer;
          this.pendingQueuedAnswer = null;
          if (queued) {
            void this.refreshContext();
            void this.dispatchPrompt(queued);
            return;
          }

          void this.refreshContext().then(() => {
            if (
              !failed &&
              !wasStoppedByUser &&
              !hasQuestion &&
              this.viewSession &&
              this.plugin.settings.autoContinueOnLimit &&
              this.contextLimit > 0 &&
              this.contextUsed >= this.contextLimit * 0.92 &&
              !this.running
            ) {
              new Notice(
                this.plugin.t(
                  "Context limit reached: generating summary for a new session..."
                )
              );
              this.continueInNewSession();
            }
          });
        },
      }
    );

    this.currentProc = proc;
  }

  private addUserMessage(text: string, ctxLabel?: string): void {
    renderUserBubble(
      this.messagesEl,
      text,
      ctxLabel,
      (s) => this.plugin.t(s),
      (t) => this.copyText(t)
    );
    this.scrollToBottom();
  }

  private resetSessionRenderComponent(): Component {
    if (this.sessionRenderComponent) {
      this.removeChild(this.sessionRenderComponent);
      this.sessionRenderComponent = null;
    }
    this.sessionRenderComponent = this.addChild(new Component());
    return this.sessionRenderComponent;
  }

  private addAssistantMessage(): AssistantBubble {
    const row = this.messagesEl.createDiv({
      cls: "opencode-message opencode-message--assistant",
    });
    const renderParent =
      this.sessionRenderComponent ?? this.resetSessionRenderComponent();
    const bubble = new AssistantBubble(
      row,
      this.app,
      renderParent,
      this.assistantLabel(),
      (s) => this.plugin.t(s),
      this.plugin.settings.showToolIO,
      () => this.scheduleScroll(),
      (t) => this.copyText(t),
      (total, input, output, cost) =>
        this.fmtTokens(total, input, output, cost, this.sessionEngine()),
      (formattedAnswer) => this.handleQuestionAnswer(formattedAnswer),
      this.assistantIcon(),
      this.plugin.settings.showThinking
    );
    this.activeBubble?.dispose();
    this.activeBubble = bubble;
    this.scrollToBottom();
    return bubble;
  }

  private handleQuestionAnswer(formattedAnswer: string): void {
    if (!formattedAnswer.trim()) return;
    if (this.running) {
      this.pendingQueuedAnswer = formattedAnswer;
      this.stoppedByUser = true;
      this.currentProc?.abort();
    } else {
      void this.dispatchPrompt(formattedAnswer);
    }
  }

  private addErrorBubble(msg: string): void {
    renderErrorBubble(
      this.messagesEl,
      redact(msg),
      (s) => this.plugin.t(s),
      (t) => this.copyText(t)
    );
    this.scrollToBottom();
  }

  copyText(text: string): void {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        new Notice(this.plugin.t("Text copied."));
      })
      .catch((e) => {
        new Notice(
          `${this.plugin.t("Error:")} ${redact((e as Error)?.message || String(e))}`
        );
      });
  }

  private handleStreamError(err: string): void {
    if (!this.plugin.settings.autoApprove && isPermissionError(err)) {
      this.renderPermissionError(err);
      return;
    }
    const isImageError =
      /does not support image/i.test(err) ||
      /multimodal/i.test(err) ||
      /image.*not supported/i.test(err);
    if (isImageError) {
      this.addErrorBubble(
        this.plugin.t(
          "The selected model does not support images. Remove the " +
            "attached image or choose a multimodal (vision) model " +
            "from the Model menu."
        )
      );
      return;
    }
    const isSessionMissing =
      /session.*not found/i.test(err) ||
      /no such session/i.test(err) ||
      /session does not exist/i.test(err);
    if (isSessionMissing) {
      this.addErrorBubble(
        this.plugin.t(
          "The saved session no longer exists: a new one will be " +
            "created, resend the message."
        )
      );
      const missingEngine = this.sessionEngine();
      if (this.viewSession && this.plugin.settings.sessionEngines) {
        delete this.plugin.settings.sessionEngines[this.viewSession];
      }
      this.viewSession = "";
      this.plugin.settings.sessionId = "";
      void this.plugin.saveSettings(false);
      invalidateSessionListCache(this.plugin, missingEngine);
      void this.populateSessionSelect();
      return;
    }
    this.addErrorBubble(err);
  }

  private handleProcessFailure(code: number): void {
    if (this.hadStreamError) return;
    const rawDetail = this.lastStderr.trim().replace(/\s+/g, " ").slice(0, 300);
    const detail = redact(rawDetail);
    if (!this.plugin.settings.autoApprove && isPermissionError(rawDetail)) {
      this.renderPermissionError(detail);
      return;
    }
    const exitKey =
      "The agent process exited with code $1. Check the binary path " +
      "and the model in the settings.";
    const base = substitute(this.plugin.t(exitKey), code);
    this.addErrorBubble(detail ? `${base} (${detail})` : base);
  }

  loadHistoryForSession(sessionId: string): void {
    this.activeBubble?.dispose();
    this.activeBubble = null;
    const renderComp = this.resetSessionRenderComponent();
    this.messagesEl.empty();
    this.autoScrollEnabled = true;
    this.resetStats();
    this.contextSeq++;
    this.contextUsed = 0;
    this.contextBaseInput = 0;
    this.contextRunInput = 0;
    this.contextLimit = 0;
    const engine = this.sessionEngine();
    this.lastEngineModelKey = `${engine}\0${this.activeModelFor(engine)}`;
    this.updateContextUsage();
    this.updateModelBtn();

    if (!sessionId) {
      this.addWelcome();
      return;
    }

    const history = this.plugin.getHistory(sessionId);
    if (!history || history.length === 0) {
      this.addWelcome();
      void this.refreshContext();
      return;
    }

    for (const rec of history) {
      if (rec.role === "user") {
        this.addUserMessage(rec.text, rec.contextLabel);
      } else {
        renderHistoryAssistantRow(
          this.messagesEl,
          this.app,
          renderComp,
          rec,
          this.assistantLabel(),
          this.assistantIcon(),
          this.plugin.settings.showThinking,
          (s) => this.plugin.t(s),
          (t) => this.copyText(t),
          (tot, inp, out, cost) =>
            this.fmtTokens(tot, inp, out, cost, this.sessionEngine())
        );
        if (rec.tokens) {
          const inp = rec.tokens.input ?? 0;
          const out = rec.tokens.output ?? 0;
          const reas = rec.tokens.reasoning ?? 0;
          this.addStats({
            tokens: { ...rec.tokens, total: inp + out + reas },
            cost: rec.cost,
          });
        }
      }
    }
    this.scrollToBottom();
    void this.refreshContext();
  }

  fmtTokens(
    total: number,
    input: number,
    output: number,
    cost?: number,
    engine?: EngineType
  ): string {
    const locale = this.plugin.settings.language === "it" ? "it-IT" : "en-US";
    const tokLbl = this.plugin.t("Token:");
    const inLbl = this.plugin.t("in");
    const outLbl = this.plugin.t("out");
    const totStr = total.toLocaleString(locale);
    const inStr = input.toLocaleString(locale);
    const outStr = output.toLocaleString(locale);
    const parts = [
      `${tokLbl} ${totStr} (${inStr} ${inLbl} / ${outStr} ${outLbl})`,
    ];
    const provider = this.plugin.registry.get(engine ?? this.sessionEngine());
    if (provider?.included) {
      const inc = this.plugin.t("included");
      parts.push(provider.costNote ? `(${provider.costNote})` : `(${inc})`);
    } else if (typeof cost === "number" && cost > 0) {
      parts.push(`${this.plugin.t("Cost:")} ${cost.toFixed(4)} $`);
    }
    return parts.join(" · ");
  }

  private setRunningUI(running: boolean): void {
    if (this.sendBtn) this.sendBtn.toggleClass("hidden", running);
    if (this.stopBtn) this.stopBtn.toggleClass("hidden", !running);
    if (this.inputEl) this.inputEl.disabled = running;
  }

  private isNearBottom(thresholdPx = 80): boolean {
    if (!this.messagesEl) return true;
    const distance =
      this.messagesEl.scrollHeight -
      this.messagesEl.scrollTop -
      this.messagesEl.clientHeight;
    return distance <= thresholdPx;
  }

  scrollToBottom(force = true): void {
    if (!this.messagesEl) return;
    if (force) this.autoScrollEnabled = true;
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  scheduleScroll(): void {
    if (!this.autoScrollEnabled || this.renderTimer !== null) return;
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = null;
      if (this.autoScrollEnabled) this.scrollToBottom(false);
    }, 120);
  }
}
