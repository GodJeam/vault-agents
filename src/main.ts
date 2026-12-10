import { FileSystemAdapter, Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { CHAT_VIEW_TYPE, ChatView } from "./features/chat";
import {
  OpencodeRunner,
  AntigravityRunner,
  HermesRunner,
  PiRunner,
} from "./providers";
import { ProviderRegistry } from "./core/registry";
import type { AgentProvider, RunnerHost } from "./core/provider";
import { pruneHistoryMap } from "./core/history";
import {
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_TEXT,
  getEngineConfig,
  migrateSettings,
  type EngineConfig,
  type HistoryMap,
  type HistoryMessage,
  type ModelCatalogEntry,
  type PluginSettings,
} from "./core/types";
import { MODEL_CACHE_TTL_MS } from "./core/modelCatalog";
import { VaultAgentsSettingTab } from "./features/settings/settingsTab";
import { registerAgentIcons } from "./shared/agentIcons";
import { translate, type TranslatableText } from "./i18n";

export type {
  HistoryUser,
  HistoryAssistant,
  HistoryMessage,
  HistoryMap,
} from "./core/types";

export default class VaultAgentsPlugin extends Plugin implements RunnerHost {
  declare settings: PluginSettings;
  histories: HistoryMap = {};
  registry!: ProviderRegistry;
  private saveTimer: number | null = null;

  getRunnerForSession(sessionId?: string): AgentProvider {
    return this.registry.resolveProvider(
      this.settings.engine,
      sessionId,
      this.settings.sessionEngines
    );
  }

  getEngineConfig(engineId: string): EngineConfig {
    return getEngineConfig(this.settings, engineId);
  }

  getVaultPath(): string | null {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    return null;
  }

  async onload(): Promise<void> {
    registerAgentIcons();
    const raw = (await this.loadData()) as Record<string, unknown> | null;
    const migrated = migrateSettings(raw);
    this.settings = migrated.settings;
    this.histories = migrated.histories;

    this.registry = new ProviderRegistry();
    this.registry.register(new OpencodeRunner(this));
    this.registry.register(new AntigravityRunner(this));
    this.registry.register(new HermesRunner(this));
    this.registry.register(new PiRunner(this));

    // Database cleanup is intentionally NOT run on load: it mutates the
    // OpenCode SQLite database and could remove data still in use. It is
    // available on demand from the settings tab.
    const t = this.t.bind(this);

    this.registerView(CHAT_VIEW_TYPE, (leaf) => new ChatView(leaf, this));

    this.addRibbonIcon("bot", t("New Vault Agents chat"), () => {
      void this.openNewChatView();
    });

    this.addCommand({
      id: "open-chat",
      name: t("Open Vault Agents chat"),
      callback: () => this.openChatView(),
    });

    this.addCommand({
      id: "new-chat",
      name: t("New Vault Agents chat"),
      callback: () => this.openNewChatView(),
    });

    this.addCommand({
      id: "continue-new-session",
      name: t("Continue in a new session (by summarizing)"),
      callback: async () => {
        const chat = await this.openChatView();
        chat.continueInNewSession();
      },
    });

    this.addCommand({
      id: "send-selection",
      name: t("Send selection to agent"),
      editorCallback: (editor, view) => {
        const selection = editor.getSelection();
        if (!selection.trim()) {
          new Notice(t("No text selected"));
          return;
        }
        const label = view.file ? view.file.path : "selection";
        this.openChatView().then((chat) => {
          chat.setContext({ label, content: selection });
          chat.focusInput();
        });
      },
    });

    this.addCommand({
      id: "use-current-note",
      name: t("Use the current note as context"),
      callback: async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice(t("No active note"));
          return;
        }
        const content = await this.app.vault.cachedRead(file);
        const chat = await this.openChatView();
        chat.setContext({ label: file.path, content });
        chat.focusInput();
      },
    });

    this.addCommand({
      id: "analyze-current-note",
      name: t("Analyze the current note with agent"),
      callback: async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          new Notice(t("No active note"));
          return;
        }
        const content = await this.app.vault.cachedRead(file);
        const chat = await this.openChatView();
        chat.setContext({ label: file.path, content });
        chat.sendText(
          t(
            "Analyze the content of the attached note below: provide a " +
              "summary, key points, possible links with other vault notes " +
              "and suggestions to develop it."
          )
        );
      },
    });

    this.addCommand({
      id: "reset-session",
      name: t("Reset the active session"),
      callback: async () => {
        await this.resetActiveSession();
        new Notice(t("Session reset."));
      },
    });

    this.addSettingTab(new VaultAgentsSettingTab(this.app, this));
  }

  // Translate a UI string according to the selected language.
  t(text: TranslatableText): string {
    return translate(this.settings?.language ?? "en", text);
  }

  async openChatView(): Promise<ChatView> {
    const existing = this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0];
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      return existing.view as ChatView;
    }
    return this.openNewChatView(false);
  }

  async openNewChatView(resetSession = true): Promise<ChatView> {
    const { workspace } = this.app;
    const hadExistingChat =
      workspace.getLeavesOfType(CHAT_VIEW_TYPE).length > 0;
    let leaf: WorkspaceLeaf;
    try {
      leaf = workspace.getLeaf("split", "vertical");
    } catch {
      leaf = workspace.getLeaf(true);
    }
    if (resetSession && hadExistingChat) {
      this.settings.sessionId = "";
    }
    await leaf.setViewState({ type: CHAT_VIEW_TYPE, active: true });
    await workspace.revealLeaf(leaf);
    const view = leaf.view as ChatView;
    if (resetSession && hadExistingChat) {
      this.scheduleSaveSettings();
    }
    return view;
  }

  onunload(): void {
    // Kill running CLI subprocesses synchronously first: Obsidian does not
    // await an async onunload(), so deferring killAll behind flushSave could
    // leave orphaned processes on shutdown.
    if (this.registry) {
      for (const provider of this.registry.getAll()) {
        provider.killAll();
      }
    }
    void this.flushSave().catch((e) => {
      console.debug("[vault-agents] flushSave on unload failed:", e);
    });
  }

  private collectKeepIds(): string[] {
    const ids = new Set<string>();
    if (this.settings.sessionId) ids.add(this.settings.sessionId);
    for (const id of this.settings.pinned ?? []) {
      if (id) ids.add(id);
    }
    for (const leaf of this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)) {
      if (leaf.view instanceof ChatView) {
        const id = leaf.view.getSessionId();
        if (id) ids.add(id);
      }
    }
    return Array.from(ids);
  }

  private pruneHistories(): void {
    const maxSessions = Math.max(
      1,
      Math.trunc(this.settings.historyMaxSessions) || 50
    );
    const maxBytes = Math.max(0, this.settings.historyMaxBytes);
    const before = Object.keys(this.histories);
    const pruned = pruneHistoryMap(this.histories, {
      maxSessions,
      maxBytes,
      keepIds: this.collectKeepIds(),
    });
    const removed = before.filter((id) => !(id in pruned));
    if (removed.length > 0) {
      for (const id of removed) {
        if (this.settings.sessionEngines) delete this.settings.sessionEngines[id];
        if (this.settings.sessionTitles) delete this.settings.sessionTitles[id];
      }
    }
    this.histories = pruned;
  }

  private buildSavePayload(): Record<string, unknown> {
    this.pruneHistories();
    return {
      ...this.settings,
      histories: this.settings.saveHistory ? this.histories : {},
    };
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveData(this.buildSavePayload());
    }, 500);
  }

  private async flushSave(): Promise<void> {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.saveData(this.buildSavePayload());
  }

  getHistory(sessionId: string): HistoryMessage[] {
    return this.histories[sessionId] ?? [];
  }

  async appendHistory(sessionId: string, msg: HistoryMessage): Promise<void> {
    if (!sessionId) return;
    const cap = (s: string | undefined): string | undefined =>
      s && s.length > MAX_HISTORY_TEXT
        ? s.slice(0, MAX_HISTORY_TEXT) + "…"
        : s;
    const cloned: HistoryMessage =
      msg.role === "assistant"
        ? {
            ...msg,
            text: cap(msg.text) ?? "",
            reasoning: cap(msg.reasoning),
            timestamp: msg.timestamp ?? Date.now(),
          }
        : {
            ...msg,
            text: cap(msg.text) ?? "",
            timestamp: msg.timestamp ?? Date.now(),
          };
    if (!this.histories[sessionId]) this.histories[sessionId] = [];
    const arr = this.histories[sessionId];
    arr.push(cloned);
    if (arr.length > MAX_HISTORY_MESSAGES) {
      arr.splice(0, arr.length - MAX_HISTORY_MESSAGES);
    }
    this.scheduleSave();
  }

  async deleteHistory(sessionId: string): Promise<void> {
    delete this.histories[sessionId];
    this.scheduleSave();
  }

  async resetActiveSession(): Promise<void> {
    this.settings.sessionId = "";
    for (const leaf of this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)) {
      if (leaf.view instanceof ChatView) {
        leaf.view.startNewSession(true, false);
      }
    }
    await this.saveSettings();
  }

  private refreshOpenViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(CHAT_VIEW_TYPE)) {
      if (leaf.view instanceof ChatView) {
        leaf.view.refreshSettings();
      }
    }
  }

  scheduleSaveSettings(refreshViews = true): void {
    this.scheduleSave();
    if (refreshViews) this.refreshOpenViews();
  }

  async saveSettings(refreshViews = true): Promise<void> {
    await this.flushSave();
    if (refreshViews) this.refreshOpenViews();
  }

  async flushPendingSave(): Promise<void> {
    if (this.saveTimer !== null) {
      await this.flushSave();
    }
  }

  /**
   * Return the best synchronously available model catalog for `provider`:
   * 1) in-memory live catalog, 2) persisted disk cache (with TTL check),
   * 3) provider static fallback.
   */
  getCatalogSnapshot(provider: AgentProvider): {
    entries: ModelCatalogEntry[];
    isFresh: boolean;
  } {
    const live = provider.getCachedModelCatalog?.() ?? [];
    if (live.length > 0) {
      return { entries: live, isFresh: true };
    }
    const key = provider.getModelCacheKey?.() ?? "";
    const persisted = this.settings.modelCache?.[provider.id];
    if (
      persisted &&
      persisted.entries.length > 0 &&
      (!key || persisted.key === key)
    ) {
      const isFresh =
        persisted.fetchedAt > 0 &&
        Date.now() - persisted.fetchedAt < MODEL_CACHE_TTL_MS;
      return { entries: persisted.entries, isFresh };
    }
    const fallback = provider.getFallbackModelCatalog?.() ?? [];
    return { entries: fallback, isFresh: false };
  }

  saveModelCatalog(
    provider: AgentProvider,
    entries: ModelCatalogEntry[]
  ): void {
    if (entries.length === 0) return;
    if (!this.settings.modelCache) this.settings.modelCache = {};
    this.settings.modelCache[provider.id] = {
      key: provider.getModelCacheKey?.() ?? "",
      entries,
      fetchedAt: Date.now(),
    };
    this.scheduleSaveSettings(false);
  }
}