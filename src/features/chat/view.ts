import {
  Component,
  ItemView,
  Notice,
  WorkspaceLeaf,
  setIcon,
} from "obsidian";
import type VaultAgentsPlugin from "../../main";
import type { AgentProvider } from "../../core/provider";
import type { EngineType, FinishInfo } from "../../core/types";
import { StatsModal, confirmAutoApproveModal } from "../../shared/modals";
import { CONDUIT_ICON_ID, renderConduitColorLogo } from "../../shared/agentIcons";
import { redact } from "../../core/redact";
import type { SessionStats, TurnContext } from "./types";
import {
  AssistantBubble,
  renderErrorBubble,
  renderHistoryAssistantRow,
  renderPermissionBubble,
  renderUserBubble,
} from "./messageBubble";
import { SuggestPopup } from "./suggestPopup";
import { AttachmentManager } from "./attachmentManager";
import {
  buildLocalContinuationPrompt,
  fetchDisplayedSessions,
} from "./sessionControls";
import {
  openAgentPickerModal,
  openEffortMenuForEngine,
  openModelPickerModal,
  updateSelectorButtons,
} from "./selectorControls";
import {
  deleteSessionWithModal,
  formatTokenSummary,
  renameSessionWithModal,
  toggleSessionPin,
} from "./sessionActions";
import { ChatTurnRunner } from "./turnRunner";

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
  private autoApproveBtn!: HTMLButtonElement;
  private attachmentManager!: AttachmentManager;
  private suggestPopup!: SuggestPopup;
  private turnRunner: ChatTurnRunner;

  private viewSession: string;
  private populateSeq = 0;
  private contextSeq = 0;
  private closed = false;
  private lastEngineModelKey = "";
  private dispatching = false;
  private context: TurnContext | null = null;
  private renderTimer: number | null = null;
  private stats: SessionStats = { input: 0, output: 0, total: 0, cost: 0 };
  private contextLimit = 0;
  private contextUsed = 0;
  private contextBaseInput = 0;
  private contextRunInput = 0;
  private activeBubble: AssistantBubble | null = null;
  private sessionRenderComponent: Component | null = null;
  private autoScrollEnabled = true;
  private autoApproveHintShown = false;

  constructor(leaf: WorkspaceLeaf, plugin: VaultAgentsPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.viewSession = plugin.settings.sessionId;
    this.turnRunner = new ChatTurnRunner({
      plugin: this.plugin,
      getRunner: () => this.getRunner(),
      getViewSession: () => this.viewSession,
      setViewSession: (id) => {
        this.viewSession = id;
      },
      getSessionEngine: () => this.sessionEngine(),
      addAssistantMessage: () => this.addAssistantMessage(),
      getActiveBubble: () => this.activeBubble,
      addErrorBubble: (msg) => this.addErrorBubble(msg),
      renderPermissionError: (detail) => this.renderPermissionError(detail),
      setRunningUI: (running) => this.setRunningUI(running),
      addStats: (info) => this.addStats(info),
      resetRunContextInput: () => {
        this.contextRunInput = 0;
      },
      updateLiveContextUsage: (used, limit) => {
        if (limit && limit > 0) this.contextLimit = limit;
        if (used > 0) {
          this.contextRunInput = used;
          this.contextUsed = Math.max(this.contextBaseInput, this.contextRunInput);
        }
        this.updateContextUsage();
      },
      getContextUsageSnapshot: () => ({
        used: this.contextUsed,
        limit: this.contextLimit,
      }),
      refreshContext: () => this.refreshContext(),
      populateSessionSelect: () => this.populateSessionSelect(),
      scrollToBottom: (force = true) => this.scrollToBottom(force),
      dispatchPrompt: (raw) => this.dispatchPrompt(raw),
      buildLocalContinuation: (sid) =>
        buildLocalContinuationPrompt(this.plugin, sid, this.assistantLabel()),
      finishContinuation: (prompt, notice) =>
        this.finishContinuation(prompt, notice),
    });
  }

  getRunner(): AgentProvider {
    return this.plugin.getRunnerForSession(this.viewSession);
  }

  /** Session currently displayed in this chat view (for history retention). */
  getSessionId(): string {
    return this.viewSession;
  }

  private isBusy(): boolean {
    return this.turnRunner.isRunning() || this.dispatching;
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
    return this.plugin.t("Conduit chat");
  }

  getIcon(): string {
    return CONDUIT_ICON_ID;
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
    this.populateSeq++;
    this.contextSeq++;
    this.turnRunner.dispose();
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

  continueInNewSession(): void {
    this.turnRunner.runContinuationSummary();
  }

  startNewSession(silent = false, persist = true): void {
    if (this.isBusy()) {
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
      if (this.isBusy()) {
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
    add.addEventListener("click", () => void this.attachCurrentNote());

    this.updateContextBar();
  }

  private togglePin(): void {
    toggleSessionPin(this.plugin, this.viewSession, () => {
      void this.populateSessionSelect();
    });
  }

  private renameCurrentSession(): void {
    const id = this.viewSession;
    const current = this.sessionSelect.selectedOptions[0]?.textContent ?? id;
    renameSessionWithModal(
      this.app,
      this.plugin,
      id,
      current,
      this.sessionEngine(),
      this.getRunner(),
      () => {
        void this.populateSessionSelect();
      }
    );
  }

  private deleteCurrentSession(): void {
    const id = this.viewSession;
    const title = this.sessionSelect.selectedOptions[0]?.textContent ?? id;
    deleteSessionWithModal(
      this.app,
      this.plugin,
      id,
      title,
      this.getRunner(),
      async (deletedId) => {
        if (this.viewSession === deletedId) {
          this.viewSession = "";
          this.plugin.settings.sessionId = "";
        }
        await this.plugin.saveSettings(false);
        await this.populateSessionSelect();
        this.loadHistoryForSession(this.viewSession);
      }
    );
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
      () => this.confirmEnableAutoApprove(() => this.turnRunner.retryLastRun()),
      () => this.turnRunner.retryLastRun(),
      (text) => this.copyText(text)
    );
    this.scrollToBottom();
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
      attr: { placeholder: this.plugin.t(placeholderKey) },
    });

    this.suggestPopup = new SuggestPopup(
      inputArea,
      this.inputEl,
      this.app,
      this.plugin,
      {
        onOpenAgentList: () => this.openAgentList(),
        onOpenModelList: () => this.openModelList(),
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
    this.stopBtn.addEventListener("click", () => this.turnRunner.requestStop());
  }

  private updateModelBtn(): void {
    const engine = this.sessionEngine();
    updateSelectorButtons(
      {
        agentBtn: this.agentBtn,
        modelBtn: this.modelBtn,
        effortBtn: this.effortBtn,
      },
      this.plugin,
      engine,
      this.engineLabel(engine)
    );
  }

  private openEffortMenu(ev: MouseEvent): void {
    openEffortMenuForEngine(ev, this.plugin, this.sessionEngine(), () => {
      this.updateModelBtn();
      this.updateStatsBar();
    });
  }

  private openAgentList(): void {
    if (this.isBusy()) {
      new Notice(this.plugin.t("There is already a request in progress."));
      return;
    }
    openAgentPickerModal(
      this.app,
      this.plugin,
      this.sessionEngine(),
      (_item, engineChanged) => {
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
      }
    );
  }

  private openModelList(): void {
    openModelPickerModal(
      this.app,
      this.plugin,
      this.sessionEngine(),
      this.viewSession,
      () => {
        this.updateModelBtn();
        this.updateStatsBar();
        this.contextLimit = 0;
        void this.refreshContext();
      }
    );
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
    const card = this.messagesEl.createDiv({
      cls: "opencode-welcome va-welcome-card",
    });

    const logoEl = card.createDiv({ cls: "va-welcome-logo" });
    renderConduitColorLogo(logoEl);

    card.createDiv({ text: "Conduit", cls: "va-welcome-title" });
    card.createDiv({
      text: this.plugin.t(
        "Connect local AI CLI agents directly to your notes."
      ),
      cls: "va-welcome-desc",
    });

    const hints = card.createDiv({ cls: "va-welcome-hints" });
    const shortcuts: Array<{ trigger: string; label: string }> = [
      { trigger: "/", label: this.plugin.t("Commands") },
      { trigger: "@", label: this.plugin.t("Attach file") },
      { trigger: "!", label: this.plugin.t("Quick actions") },
    ];
    for (const s of shortcuts) {
      const btn = hints.createEl("button", {
        cls: "va-welcome-hint-chip",
        attr: { type: "button" },
      });
      btn.createSpan({ text: s.trigger, cls: "va-welcome-hint-key" });
      btn.createSpan({ text: s.label, cls: "va-welcome-hint-label" });
      btn.addEventListener("click", () => {
        if (!this.inputEl || this.isBusy()) return;
        this.inputEl.value = s.trigger;
        this.inputEl.focus();
        this.inputEl.setSelectionRange(s.trigger.length, s.trigger.length);
        this.autoResizeInput();
        this.suggestPopup?.onInputChange();
      });
    }
  }

  private async send(): Promise<void> {
    const raw = this.inputEl.value.trim();
    if (!raw || this.isBusy()) return;
    this.inputEl.value = "";
    this.autoResizeInput();
    await this.dispatchPrompt(raw);
  }

  private async dispatchPrompt(rawText: string): Promise<void> {
    const raw = rawText.trim();
    if (!raw || this.isBusy()) return;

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

    const currentSession = this.viewSession;
    if (currentSession) {
      this.turnRunner.setPendingUser(null);
      void this.plugin.appendHistory(currentSession, {
        role: "user",
        text: raw,
        contextLabel: ctxLabel,
      });
    } else {
      this.turnRunner.setPendingUser({ text: raw, contextLabel: ctxLabel });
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
      this.turnRunner.runTurn(prompt, filePaths);
    } catch (e) {
      this.dispatching = false;
      if (this.sendBtn) this.sendBtn.disabled = false;
      if (this.inputEl && !this.turnRunner.isRunning()) {
        this.inputEl.disabled = false;
      }
      new Notice(`${this.plugin.t("Error:")} ${redact((e as Error).message)}`);
    }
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
      (formattedAnswer) => this.turnRunner.handleQuestionAnswer(formattedAnswer),
      this.assistantIcon(),
      this.plugin.settings.showThinking
    );
    this.activeBubble?.dispose();
    this.activeBubble = bubble;
    this.scrollToBottom();
    return bubble;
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
    return formatTokenSummary(
      this.plugin,
      total,
      input,
      output,
      cost,
      engine ?? this.sessionEngine()
    );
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
