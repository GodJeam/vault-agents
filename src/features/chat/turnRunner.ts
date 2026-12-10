import { Notice } from "obsidian";
import type VaultAgentsPlugin from "../../main";
import type { AgentProvider } from "../../core/provider";
import type { EngineType, FinishInfo, RunHandle } from "../../core/types";
import { isPermissionError } from "../../core/permissionError";
import { redact } from "../../core/redact";
import { substitute } from "../../i18n";
import type { AssistantBubble } from "./messageBubble";
import { invalidateSessionListCache } from "./sessionControls";

export interface PendingUserMessage {
  text: string;
  contextLabel?: string;
}

export interface TurnRunnerHost {
  readonly plugin: VaultAgentsPlugin;
  getRunner(): AgentProvider;
  getViewSession(): string;
  setViewSession(sessionId: string): void;
  getSessionEngine(): EngineType;
  addAssistantMessage(): AssistantBubble;
  getActiveBubble(): AssistantBubble | null;
  addErrorBubble(msg: string): void;
  renderPermissionError(detail: string): void;
  setRunningUI(running: boolean): void;
  addStats(info: FinishInfo): void;
  resetRunContextInput(): void;
  updateLiveContextUsage(used: number, limit?: number): void;
  getContextUsageSnapshot(): { used: number; limit: number };
  refreshContext(): Promise<void>;
  populateSessionSelect(): Promise<void>;
  scrollToBottom(force?: boolean): void;
  dispatchPrompt(rawText: string): Promise<void>;
  buildLocalContinuation(sessionId: string): string;
  finishContinuation(prompt: string, notice: string): void;
}

/**
 * Coordinates streaming agent turns, session continuation summaries,
 * activity/stuck watchdogs, error recovery, and user stop/retry controls.
 */
export class ChatTurnRunner {
  private host: TurnRunnerHost;
  private running = false;
  private runSeq = 0;
  private currentProc: RunHandle | null = null;
  private hadStreamError = false;
  private stoppedByUser = false;
  private lastStderr = "";
  private lastRun: { prompt: string; fileAttachments: string[] } | null = null;
  private pendingUser: PendingUserMessage | null = null;
  private pendingQueuedAnswer: string | null = null;
  private activityTimer: number | null = null;
  private stopFallbackTimer: number | null = null;

  constructor(host: TurnRunnerHost) {
    this.host = host;
  }

  isRunning(): boolean {
    return this.running;
  }

  setPendingUser(msg: PendingUserMessage | null): void {
    this.pendingUser = msg;
  }

  retryLastRun(): void {
    if (this.running || !this.lastRun) return;
    const { prompt, fileAttachments } = this.lastRun;
    this.runTurn(prompt, [...fileAttachments]);
  }

  handleQuestionAnswer(formattedAnswer: string): void {
    if (!formattedAnswer.trim()) return;
    if (this.running) {
      this.pendingQueuedAnswer = formattedAnswer;
      this.stoppedByUser = true;
      this.currentProc?.abort();
    } else {
      void this.host.dispatchPrompt(formattedAnswer);
    }
  }

  requestStop(): void {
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
      this.clearActivityTimer();
      this.host.getActiveBubble()?.finalize();
      this.host.setRunningUI(false);
      const queued = this.pendingQueuedAnswer;
      this.pendingQueuedAnswer = null;
      if (queued) void this.host.dispatchPrompt(queued);
    }, 3000);
  }

  dispose(): void {
    this.runSeq++;
    this.pendingQueuedAnswer = null;
    this.pendingUser = null;
    this.currentProc?.abort();
    this.currentProc = null;
    this.clearStopFallbackTimer();
    this.clearActivityTimer();
  }

  runTurn(prompt: string, fileAttachments: string[]): void {
    const plugin = this.host.plugin;
    this.lastRun = { prompt, fileAttachments: [...fileAttachments] };
    const bubble = this.host.addAssistantMessage();
    let currentActivity = plugin.t("Connecting to agent...");
    bubble.setActivity(currentActivity);

    this.running = true;
    this.hadStreamError = false;
    this.stoppedByUser = false;
    this.lastStderr = "";
    this.host.resetRunContextInput();
    this.host.setRunningUI(true);

    let lastEventTime = Date.now();
    let hasQuestion = false;
    let awaitingPermissionCount = 0;
    this.clearActivityTimer();
    this.activityTimer = window.setInterval(() => {
      if (!this.running) {
        this.clearActivityTimer();
        return;
      }
      if (awaitingPermissionCount > 0) {
        return;
      }
      const idleSec = Math.floor((Date.now() - lastEventTime) / 1000);
      const agoLabel = substitute(plugin.t("last update $1s ago"), idleSec);
      if (idleSec >= 20) {
        const stuck = plugin.t("Possibly stuck");
        bubble.setActivity(`${currentActivity} · ${agoLabel} (${stuck})`, true);
      } else if (idleSec >= 6) {
        bubble.setActivity(`${currentActivity} · ${agoLabel}`);
      }
    }, 2000);

    const mySeq = ++this.runSeq;
    const isCurrent = () => this.runSeq === mySeq;
    const runner = this.host.getRunner();
    const proc = runner.runStream(
      {
        prompt,
        fileAttachments,
        sessionId: this.host.getViewSession(),
      },
      {
        onSession: (id) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          if (this.host.getViewSession() !== id) {
            this.host.setViewSession(id);
            plugin.settings.sessionId = id;
            if (!plugin.settings.sessionEngines) {
              plugin.settings.sessionEngines = {};
            }
            plugin.settings.sessionEngines[id] = runner.id;
            void plugin.saveSettings(false);
            invalidateSessionListCache(plugin, runner.id);
            void this.host.populateSessionSelect();
          }
          if (this.pendingUser) {
            void plugin.appendHistory(id, {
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
          currentActivity = plugin.t("Writing response...");
          bubble.setActivity(currentActivity);
          bubble.setText(text);
        },
        onReasoning: (text) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          currentActivity = plugin.t("Thinking...");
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
          currentActivity = plugin.t("Waiting for your answer...");
          bubble.setActivity(currentActivity);
          bubble.addQuestions(questions);
        },
        onPermissionRequest: (permReq) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          awaitingPermissionCount++;
          currentActivity = plugin.t("Waiting for permission...");
          bubble.setActivity(currentActivity, true);
          bubble.addPermissionRequest(permReq, () => {
            awaitingPermissionCount = Math.max(0, awaitingPermissionCount - 1);
            lastEventTime = Date.now();
          });
          this.host.scrollToBottom();
        },
        onContextUsage: (used, limit) => {
          if (!isCurrent()) return;
          this.host.updateLiveContextUsage(used, limit);
        },
        onFinish: (info) => {
          if (!isCurrent()) return;
          lastEventTime = Date.now();
          bubble.setFinish(info);
          this.host.addStats(info);
          if (info.tokens) {
            const stepContextTokens =
              (info.tokens.input ?? 0) +
              (info.tokens.cache?.read ?? 0) +
              (info.tokens.cache?.write ?? 0);
            if (stepContextTokens > 0) {
              this.host.updateLiveContextUsage(stepContextTokens);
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
          this.clearStopFallbackTimer();
          this.clearActivityTimer();
          bubble.finalize();
          if (!isCurrent()) return;
          if (this.currentProc === proc) this.currentProc = null;

          this.running = false;
          this.host.setRunningUI(false);

          const snap = bubble.getSnapshot();
          const hasResponse = Boolean(snap.text.trim()) || hasQuestion;
          const currentSession = this.host.getViewSession();
          if (currentSession && snap.text.trim()) {
            void plugin.appendHistory(currentSession, {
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
          invalidateSessionListCache(plugin, runner.id);
          void this.host.populateSessionSelect();

          const queued = this.pendingQueuedAnswer;
          this.pendingQueuedAnswer = null;
          if (queued) {
            void this.host.refreshContext();
            void this.host.dispatchPrompt(queued);
            return;
          }

          void this.host.refreshContext().then(() => {
            const ctx = this.host.getContextUsageSnapshot();
            if (
              !failed &&
              !wasStoppedByUser &&
              !hasQuestion &&
              this.host.getViewSession() &&
              plugin.settings.autoContinueOnLimit &&
              ctx.limit > 0 &&
              ctx.used >= ctx.limit * 0.92 &&
              !this.running
            ) {
              new Notice(
                plugin.t(
                  "Context limit reached: generating summary for a new session..."
                )
              );
              this.runContinuationSummary();
            }
          });
        },
      }
    );

    this.currentProc = proc;
  }

  runContinuationSummary(): void {
    const plugin = this.host.plugin;
    if (this.running) {
      new Notice(plugin.t("There is already a request in progress."));
      return;
    }
    const oldSession = this.host.getViewSession();
    if (!oldSession) {
      new Notice(plugin.t("Select first the session to summarize."));
      return;
    }

    const bubble = this.host.addAssistantMessage();
    bubble.status.setText(plugin.t("Generating session summary..."));

    this.running = true;
    this.hadStreamError = false;
    this.stoppedByUser = false;
    this.host.setRunningUI(true);

    const promptText = plugin.t(
      "Summarize in detail this conversation: goals, decisions made, " +
        "work done, current state and next steps. Write the summary so " +
        "the work can continue in a new session without losing context."
    );

    const mySeq = ++this.runSeq;
    const isCurrent = () => this.runSeq === mySeq;
    const runner = this.host.getRunner();
    const proc = runner.runStream(
      {
        prompt: promptText,
        fileAttachments: [],
        sessionId: oldSession,
      },
      {
        onSession: (id) => {
          if (!isCurrent()) return;
          this.host.setViewSession(id);
          plugin.settings.sessionId = id;
          if (!plugin.settings.sessionEngines) {
            plugin.settings.sessionEngines = {};
          }
          plugin.settings.sessionEngines[id] = runner.id;
          void plugin.saveSettings(false);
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
          this.host.addErrorBubble(err);
        },
        onRaw: (line) => {
          if (isCurrent()) this.lastStderr = line;
        },
        onDone: (code) => {
          this.clearStopFallbackTimer();
          bubble.finalize();
          if (!isCurrent()) return;
          if (this.currentProc === proc) this.currentProc = null;
          this.running = false;
          this.host.setRunningUI(false);
          const summary = bubble.getSnapshot().text.trim();
          const failed = (code !== 0 && !summary) || this.hadStreamError;
          if (failed && !this.stoppedByUser) {
            if (!this.hadStreamError) {
              const detail = this.lastStderr
                .trim()
                .replace(/\s+/g, " ")
                .slice(0, 300);
              const failMsg = plugin.t(
                "The session summary could not be generated."
              );
              const base = `${failMsg} (${code}).`;
              this.host.addErrorBubble(detail ? `${base} ${detail}` : base);
            }
            const limitNotice = plugin.t(
              "Session at the limit: new session created " +
                "with the recent history."
            );
            this.host.finishContinuation(
              this.host.buildLocalContinuation(oldSession),
              limitNotice
            );
            return;
          }
          const sumHeader = plugin.t("[SUMMARY OF THE PREVIOUS SESSION]");
          const contFooter = plugin.t("Continue the work from here.");
          const prompt = summary
            ? [sumHeader, summary, "---", contFooter].join("\n\n")
            : plugin.t("Continue the work from the previous session.");
          const okNotice = plugin.t(
            "New session created with the summary of the previous one."
          );
          this.host.finishContinuation(prompt, okNotice);
        },
      }
    );
    this.currentProc = proc;
  }

  private handleStreamError(err: string): void {
    const plugin = this.host.plugin;
    if (!plugin.settings.autoApprove && isPermissionError(err)) {
      this.host.renderPermissionError(err);
      return;
    }
    const isImageError =
      /does not support image/i.test(err) ||
      /multimodal/i.test(err) ||
      /image.*not supported/i.test(err);
    if (isImageError) {
      this.host.addErrorBubble(
        plugin.t(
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
      this.host.addErrorBubble(
        plugin.t(
          "The saved session no longer exists: a new one will be " +
            "created, resend the message."
        )
      );
      const missingEngine = this.host.getSessionEngine();
      const currentSession = this.host.getViewSession();
      if (currentSession && plugin.settings.sessionEngines) {
        delete plugin.settings.sessionEngines[currentSession];
      }
      this.host.setViewSession("");
      plugin.settings.sessionId = "";
      void plugin.saveSettings(false);
      invalidateSessionListCache(plugin, missingEngine);
      void this.host.populateSessionSelect();
      return;
    }
    this.host.addErrorBubble(err);
  }

  private handleProcessFailure(code: number): void {
    const plugin = this.host.plugin;
    if (this.hadStreamError) return;
    const rawDetail = this.lastStderr.trim().replace(/\s+/g, " ").slice(0, 300);
    const detail = redact(rawDetail);
    if (!plugin.settings.autoApprove && isPermissionError(rawDetail)) {
      this.host.renderPermissionError(detail);
      return;
    }
    const exitKey =
      "The agent process exited with code $1. Check the binary path " +
      "and the model in the settings.";
    const base = substitute(plugin.t(exitKey), code);
    this.host.addErrorBubble(detail ? `${base} (${detail})` : base);
  }

  private clearActivityTimer(): void {
    if (this.activityTimer !== null) {
      clearInterval(this.activityTimer);
      this.activityTimer = null;
    }
  }

  private clearStopFallbackTimer(): void {
    if (this.stopFallbackTimer !== null) {
      clearTimeout(this.stopFallbackTimer);
      this.stopFallbackTimer = null;
    }
  }
}
