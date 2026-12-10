import { App, Component, MarkdownRenderer, setIcon } from "obsidian";
import type {
  AgentQuestion,
  FinishInfo,
  HistoryAssistant,
  PermissionRequest,
  StepInfo,
} from "../../core/types";
import { StepManager } from "./stepWidget";
import { renderQuestionCard } from "./questionCard";
import {
  renderPermissionRequestCard,
  type PermissionCardHandle,
} from "./permissionCard";
import { neutralizeRemoteMarkdown } from "./sanitize";
import { renderAgentIcon } from "../../shared/agentIcons";

export function metaWithCopy(
  row: HTMLElement,
  label: string,
  getText: () => string,
  onCopy: (text: string) => void,
  copyTitle: string,
  iconName = "bot"
): void {
  const meta = row.createDiv({ cls: "opencode-meta" });
  const iconEl = meta.createSpan({ cls: "opencode-meta-icon" });
  renderAgentIcon(iconEl, iconName);
  meta.createSpan({ text: label, cls: "opencode-meta-label" });
  meta.createSpan({ cls: "opencode-meta-spacer" });
  const btn = meta.createEl("button", {
    cls: "opencode-icon-btn",
    attr: { type: "button", title: copyTitle, "aria-label": copyTitle },
  });
  setIcon(btn, "copy");
  btn.addEventListener("click", () => onCopy(getText()));
}

export function renderUserBubble(
  container: HTMLElement,
  text: string,
  ctxLabel: string | undefined,
  t: (s: string) => string,
  onCopy: (text: string) => void
): void {
  const row = container.createDiv({
    cls: "opencode-message opencode-message--user",
  });
  metaWithCopy(row, t("You"), () => text, onCopy, t("Copy text"), "user");
  if (ctxLabel) {
    const ctxHint = row.createDiv({ cls: "opencode-context-hint" });
    const ctxIcon = ctxHint.createSpan({ cls: "opencode-context-hint-icon" });
    setIcon(ctxIcon, "file-text");
    ctxHint.createSpan({ text: `${t("with context:")} ${ctxLabel}` });
  }
  row.createDiv({ cls: "opencode-bubble", text });
}

export function renderErrorBubble(
  container: HTMLElement,
  msg: string,
  t: (s: string) => string,
  onCopy: (text: string) => void
): void {
  const row = container.createDiv({
    cls: "opencode-message opencode-message--error",
  });
  metaWithCopy(
    row,
    t("Error"),
    () => msg,
    onCopy,
    t("Copy text"),
    "alert-triangle"
  );
  row.createDiv({ cls: "opencode-bubble", text: msg });
}

export function renderPermissionBubble(
  container: HTMLElement,
  msg: string,
  t: (s: string) => string,
  onEnable: () => void,
  onRetry: () => void,
  onCopy: (text: string) => void
): void {
  const row = container.createDiv({
    cls:
      "opencode-message opencode-message--error " +
      "opencode-message--permission",
  });
  metaWithCopy(
    row,
    t("Permission needed"),
    () => msg,
    onCopy,
    t("Copy text"),
    "shield-alert"
  );
  row.createDiv({ cls: "opencode-bubble", text: msg });

  const actions = row.createDiv({ cls: "opencode-permission-actions" });
  const enableBtn = actions.createEl("button", {
    cls: "opencode-permission-btn is-cta",
    attr: { type: "button" },
    text: t("Enable auto-approve"),
  });
  enableBtn.addEventListener("click", () => onEnable());
  const retryBtn = actions.createEl("button", {
    cls: "opencode-permission-btn",
    attr: { type: "button" },
    text: t("Retry"),
  });
  retryBtn.addEventListener("click", () => onRetry());
}

export class AssistantBubble {
  private reasoningEl: HTMLDetailsElement;
  private reasoningContent: HTMLElement;
  private contentEl: HTMLElement;
  private questionsEl: HTMLElement;
  private statsEl: HTMLElement;
  private activityBarEl: HTMLElement;
  private activityTextEl: HTMLElement;
  private activityTimerEl: HTMLElement;
  /** Backwards-compatible status accessor that updates the activity bar. */
  status: { setText: (text: string) => void };
  private stepManager: StepManager;
  private rawText = "";
  private rawReasoning = "";
  private lastRenderedText: string | null = null;
  private lastRenderedReasoning: string | null = null;
  private turnInput = 0;
  private turnOutput = 0;
  private turnReasoning = 0;
  private turnCost = 0;
  private lastCacheRead = 0;
  private lastCacheWrite = 0;
  private lastTokens?: FinishInfo["tokens"];
  private lastCost?: number;
  private renderTimer: number | null = null;
  private reasoningTimer: number | null = null;
  private elapsedTimer: number | null = null;
  private renderChild: Component | null = null;
  private permissionCards: PermissionCardHandle[] = [];
  private startedAtMs = Date.now();
  private isFinalized = false;

  constructor(
    private row: HTMLElement,
    private app: App,
    private component: Component,
    private assistantLabel: string,
    private t: (s: string) => string,
    private showIO: boolean,
    private onScrollRequest: () => void,
    private onCopy: (text: string) => void,
    private fmtTokens: (
      total: number,
      input: number,
      output: number,
      cost?: number
    ) => string,
    private onAnswerQuestion?: (formattedAnswer: string) => void,
    private assistantIcon = "bot",
    private showThinking = true
  ) {
    metaWithCopy(
      this.row,
      this.assistantLabel,
      () => this.rawText,
      this.onCopy,
      this.t("Copy text"),
      this.assistantIcon
    );
    this.reasoningEl = this.row.createEl("details", {
      cls: "opencode-reasoning hidden",
    });
    const summary = this.reasoningEl.createEl("summary");
    const brainIcon = summary.createSpan({ cls: "opencode-reasoning-icon" });
    setIcon(brainIcon, "brain");
    summary.createSpan({ text: this.t("Reasoning") });
    this.reasoningContent = this.reasoningEl.createDiv({
      cls: "opencode-reasoning-content",
    });

    const stepsEl = this.row.createDiv({ cls: "opencode-steps" });
    this.stepManager = new StepManager(
      stepsEl,
      this.t,
      this.showIO,
      this.onScrollRequest
    );

    this.contentEl = this.row.createDiv({
      cls: "opencode-bubble opencode-bubble--assistant hidden",
    });
    this.questionsEl = this.row.createDiv({
      cls: "opencode-questions-container",
    });
    this.statsEl = this.row.createDiv({ cls: "opencode-msg-stats hidden" });

    this.activityBarEl = this.row.createDiv({
      cls: "opencode-activity-bar hidden",
    });
    this.activityBarEl.createSpan({ cls: "opencode-activity-spinner" });
    this.activityTextEl = this.activityBarEl.createSpan({
      cls: "opencode-activity-text",
    });
    this.activityTimerEl = this.activityBarEl.createSpan({
      cls: "opencode-activity-timer",
    });

    this.status = {
      setText: (text: string) => this.setActivity(text),
    };
  }

  setActivity(text: string, warning = false): void {
    if (this.isFinalized) return;
    const clean = text.trim();
    if (!clean) {
      this.activityBarEl.addClass("hidden");
      return;
    }
    this.activityBarEl.removeClass("hidden");
    this.activityBarEl.toggleClass("is-warning", warning);
    this.activityTextEl.setText(clean);
    this.startElapsedClock();
  }

  private startElapsedClock(): void {
    if (this.elapsedTimer !== null) return;
    this.startedAtMs = Date.now();
    this.updateElapsedDisplay();
    this.elapsedTimer = window.setInterval(() => {
      this.updateElapsedDisplay();
    }, 1000);
  }

  private stopElapsedClock(): void {
    if (this.elapsedTimer !== null) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  private updateElapsedDisplay(): void {
    const elapsedMs = Date.now() - this.startedAtMs;
    const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    const pad = secs < 10 ? "0" : "";
    const formatted = mins > 0 ? `${mins}:${pad}${secs}` : `${secs}s`;
    this.activityTimerEl.setText(formatted);
  }

  private clearRenderChild(): void {
    if (this.renderChild) {
      this.component.removeChild(this.renderChild);
      this.renderChild = null;
    }
  }

  private nextRenderChild(): Component {
    this.clearRenderChild();
    this.renderChild = this.component.addChild(new Component());
    return this.renderChild;
  }

  setText(text: string): void {
    if (text === this.rawText) return;
    this.rawText = text;
    if (text.trim()) {
      this.contentEl.removeClass("hidden");
    }
    if (text.length <= 30000) {
      this.scheduleRender();
    } else {
      if (this.renderTimer !== null) {
        clearTimeout(this.renderTimer);
        this.renderTimer = null;
      }
      this.clearRenderChild();
      this.contentEl.empty();
      this.contentEl.textContent = text;
      this.lastRenderedText = text;
    }
    this.onScrollRequest();
  }

  private scheduleRender(): void {
    // Trailing throttle (not debounce) so fast token streams paint smoothly
    // every ~100ms instead of stalling until a pause in output.
    if (this.renderTimer !== null) return;
    this.renderTimer = window.setTimeout(() => this.flushRender(), 100);
  }

  private flushRender(): void {
    if (this.renderTimer !== null) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    if (this.rawText === this.lastRenderedText) {
      return;
    }
    this.lastRenderedText = this.rawText;
    if (this.rawText.length > 30000) {
      this.clearRenderChild();
      this.contentEl.empty();
      this.contentEl.textContent = this.rawText;
      return;
    }
    this.contentEl.empty();
    if (this.rawText.trim()) {
      this.contentEl.removeClass("hidden");
      const child = this.nextRenderChild();
      void MarkdownRenderer.render(
        this.app,
        neutralizeRemoteMarkdown(this.rawText),
        this.contentEl,
        this.app.workspace.getActiveFile()?.path ?? "",
        child
      );
    } else {
      this.clearRenderChild();
      this.contentEl.addClass("hidden");
    }
  }

  setReasoning(text: string): void {
    if (text === this.rawReasoning) return;
    this.rawReasoning = text;
    if (!this.showThinking || !text.trim()) {
      this.reasoningEl.addClass("hidden");
      return;
    }
    this.reasoningEl.removeClass("hidden");
    this.scheduleReasoningRender();
    this.onScrollRequest();
  }

  setShowThinking(show: boolean): void {
    this.showThinking = show;
    if (show && this.rawReasoning.trim()) {
      this.reasoningEl.removeClass("hidden");
      this.flushReasoningRender();
    } else {
      this.reasoningEl.addClass("hidden");
    }
  }

  private scheduleReasoningRender(): void {
    if (this.reasoningTimer !== null) return;
    this.reasoningTimer = window.setTimeout(
      () => this.flushReasoningRender(),
      100
    );
  }

  private flushReasoningRender(): void {
    if (this.reasoningTimer !== null) {
      clearTimeout(this.reasoningTimer);
      this.reasoningTimer = null;
    }
    if (this.rawReasoning === this.lastRenderedReasoning) {
      return;
    }
    this.lastRenderedReasoning = this.rawReasoning;
    const MAX = 50000;
    const shown =
      this.rawReasoning.length > MAX
        ? "… " + this.rawReasoning.slice(this.rawReasoning.length - MAX)
        : this.rawReasoning;
    this.reasoningContent.textContent = shown;
  }

  addStep(step: StepInfo): void {
    this.stepManager.addStep(step);
  }

  addQuestions(questions: AgentQuestion[]): void {
    renderQuestionCard(
      this.questionsEl,
      questions,
      this.t,
      (answer) => this.onAnswerQuestion?.(answer),
      this.onScrollRequest
    );
  }

  addPermissionRequest(
    req: PermissionRequest,
    onResolved: () => void = () => {}
  ): void {
    const handle = renderPermissionRequestCard(
      this.questionsEl,
      req,
      this.t,
      onResolved,
      this.onScrollRequest
    );
    this.permissionCards.push(handle);
  }

  setFinish(info: FinishInfo): void {
    if (info.tokens) {
      this.turnInput += info.tokens.input ?? 0;
      this.turnOutput += info.tokens.output ?? 0;
      this.turnReasoning += info.tokens.reasoning ?? 0;
      if (info.tokens.cache?.read !== undefined) {
        this.lastCacheRead = info.tokens.cache.read;
      }
      if (info.tokens.cache?.write !== undefined) {
        this.lastCacheWrite = info.tokens.cache.write;
      }
    }
    this.turnCost += info.cost ?? 0;

    if (info.tokens) {
      const total = this.turnInput + this.turnOutput + this.turnReasoning;
      this.lastTokens = {
        total,
        input: this.turnInput,
        output: this.turnOutput,
        reasoning: this.turnReasoning,
        cache:
          this.lastCacheRead > 0 || this.lastCacheWrite > 0
            ? { read: this.lastCacheRead, write: this.lastCacheWrite }
            : undefined,
      };
      this.lastCost = this.turnCost;
      this.statsEl.removeClass("hidden");
      this.statsEl.setText(
        this.fmtTokens(total, this.turnInput, this.turnOutput, this.turnCost)
      );
    }
  }

  getSnapshot(): {
    text: string;
    reasoning: string;
    tokens?: FinishInfo["tokens"];
    cost?: number;
  } {
    return {
      text: this.rawText,
      reasoning: this.rawReasoning,
      tokens: this.lastTokens,
      cost: this.lastCost,
    };
  }

  finalize(): void {
    this.isFinalized = true;
    this.stopElapsedClock();
    if (this.reasoningTimer !== null) {
      this.flushReasoningRender();
    }
    this.activityBarEl.addClass("hidden");
    this.flushRender();
    if (!this.rawText.trim()) {
      this.contentEl.addClass("hidden");
    }
    this.stepManager.finalize();
    for (const card of this.permissionCards) {
      card.cancel();
    }
    this.permissionCards = [];
  }

  dispose(): void {
    this.stopElapsedClock();
    for (const card of this.permissionCards) {
      card.cancel();
    }
    this.permissionCards = [];
    if (this.renderTimer !== null) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
    if (this.reasoningTimer !== null) {
      clearTimeout(this.reasoningTimer);
      this.reasoningTimer = null;
    }
  }
}

export function renderHistoryAssistantRow(
  container: HTMLElement,
  app: App,
  component: Component,
  rec: HistoryAssistant,
  assistantLabel: string,
  assistantIcon: string,
  showThinking: boolean,
  t: (s: string) => string,
  onCopy: (text: string) => void,
  fmtStats?: (
    total: number,
    input: number,
    output: number,
    cost?: number
  ) => string
): void {
  const row = container.createDiv({
    cls: "opencode-message opencode-message--assistant",
  });
  metaWithCopy(
    row,
    assistantLabel,
    () => rec.text,
    onCopy,
    t("Copy text"),
    assistantIcon
  );
  if (showThinking && rec.reasoning) {
    const det = row.createEl("details", { cls: "opencode-reasoning" });
    const summary = det.createEl("summary");
    const brainIcon = summary.createSpan({ cls: "opencode-reasoning-icon" });
    setIcon(brainIcon, "brain");
    summary.createSpan({ text: t("Reasoning") });
    det.createDiv({
      cls: "opencode-reasoning-content",
      text: rec.reasoning,
    });
  }
  const bubble = row.createDiv({
    cls: "opencode-bubble opencode-bubble--assistant",
  });
  if (rec.text.length <= 30000) {
    MarkdownRenderer.render(
      app,
      neutralizeRemoteMarkdown(rec.text),
      bubble,
      app.workspace.getActiveFile()?.path ?? "",
      component
    );
  } else {
    bubble.textContent = rec.text;
  }
  if (rec.tokens && fmtStats) {
    const inp = rec.tokens.input ?? 0;
    const out = rec.tokens.output ?? 0;
    const reas = rec.tokens.reasoning ?? 0;
    const tot = inp + out + reas;
    const stats = row.createDiv({ cls: "opencode-msg-stats" });
    stats.setText(fmtStats(tot, inp, out, rec.cost));
  }
}
