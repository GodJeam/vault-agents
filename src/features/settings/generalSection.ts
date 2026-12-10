import { Notice, Setting } from "obsidian";
import type { AgentProvider } from "../../core/provider";
import { SETTING_BOUNDS, clampInt } from "../../core/types";
import { redact } from "../../core/redact";
import { confirmAutoApproveModal } from "../../shared/modals";
import type { SettingsRenderContext } from "./agentSection";

function addClampedIntSetting(
  containerEl: HTMLElement,
  opts: {
    name: string;
    desc: string;
    placeholder: string;
    getValue: () => number;
    setValue: (clamped: number) => void;
    fallback: number;
    min: number;
    max: number;
    onScheduleSave: () => void;
  }
): void {
  new Setting(containerEl)
    .setName(opts.name)
    .setDesc(opts.desc)
    .addText((text) => {
      text
        .setPlaceholder(opts.placeholder)
        .setValue(String(opts.getValue()))
        .onChange((value) => {
          const trimmed = value.trim();
          if (!trimmed) return;
          const n = parseInt(trimmed, 10);
          if (!Number.isFinite(n)) return;
          opts.setValue(clampInt(n, opts.fallback, opts.min, opts.max));
          opts.onScheduleSave();
        });
      text.inputEl.addEventListener("blur", () => {
        text.setValue(String(opts.getValue()));
      });
    });
}

/**
 * Render general behavior, chat history retention, document conversion,
 * and optional provider database self-cleanup sections.
 */
export function renderGeneralSettingsSections(
  ctx: SettingsRenderContext,
  activeProvider: AgentProvider
): void {
  const { app, plugin, containerEl, redisplay } = ctx;
  const t = (s: string) => plugin.t(s);
  const activeDesc = activeProvider.descriptor;

  new Setting(containerEl).setName(t("General settings")).setHeading();

  new Setting(containerEl)
    .setName(t("Auto-approve permissions"))
    .setDesc(
      t(
        "Automatically allow tool permissions (bash, file edits, etc.). " +
          "Turn it off for extra safety."
      )
    )
    .addToggle((toggle) =>
      toggle
        .setValue(plugin.settings.autoApprove)
        .onChange(async (value) => {
          if (value && !plugin.settings.autoApprove) {
            toggle.setValue(false);
            confirmAutoApproveModal(app, plugin, async () => {
              plugin.settings.autoApprove = true;
              await plugin.saveSettings();
              redisplay();
            });
            return;
          }
          plugin.settings.autoApprove = value;
          await plugin.saveSettings();
        })
    );

  new Setting(containerEl)
    .setName(t("Show reasoning"))
    .setDesc(t("Show the model's reasoning blocks."))
    .addToggle((toggle) =>
      toggle
        .setValue(plugin.settings.showThinking)
        .onChange(async (value) => {
          plugin.settings.showThinking = value;
          await plugin.saveSettings();
        })
    );

  new Setting(containerEl)
    .setName(t("Show tool details"))
    .setDesc(
      t(
        "Show the input and output of every tool executed during " +
          "the request, in collapsible blocks."
      )
    )
    .addToggle((toggle) =>
      toggle
        .setValue(plugin.settings.showToolIO)
        .onChange(async (value) => {
          plugin.settings.showToolIO = value;
          await plugin.saveSettings();
        })
    );

  new Setting(containerEl)
    .setName(t("Auto-continue on context limit"))
    .setDesc(
      t(
        "Automatically summarize and prepare a new session when context " +
          "usage exceeds 92%."
      )
    )
    .addToggle((toggle) =>
      toggle
        .setValue(plugin.settings.autoContinueOnLimit)
        .onChange(async (value) => {
          plugin.settings.autoContinueOnLimit = value;
          await plugin.saveSettings();
        })
    );

  new Setting(containerEl)
    .setName(t("Session ID"))
    .setDesc(
      t(
        "The persistent session id used for the chat. Managed " +
          "automatically. Empty = new session on next message."
      )
    )
    .addText((text) =>
      text
        .setPlaceholder(t("(automatic)"))
        .setValue(plugin.settings.sessionId)
        .onChange((value) => {
          plugin.settings.sessionId = value.trim();
          plugin.scheduleSaveSettings();
        })
    );

  new Setting(containerEl)
    .setName(t("Reset session"))
    .setDesc(
      t(
        "Clear the saved session and start from scratch " +
          "on the next message."
      )
    )
    .addButton((btn) =>
      btn.setButtonText(t("Reset")).onClick(async () => {
        await plugin.resetActiveSession();
        new Notice(
          t("Session reset: the next message will start from a new session.")
        );
        redisplay();
      })
    );

  new Setting(containerEl).setName(t("Chat history")).setHeading();

  new Setting(containerEl)
    .setName(t("Save chat history in the vault"))
    .setDesc(
      t(
        "Messages and reasoning are stored in plain text in this " +
          "plugin's data.json. Disable to keep history only for the " +
          "current session."
      )
    )
    .addToggle((toggle) =>
      toggle
        .setValue(plugin.settings.saveHistory)
        .onChange(async (value) => {
          plugin.settings.saveHistory = value;
          await plugin.saveSettings();
        })
    );

  addClampedIntSetting(containerEl, {
    name: t("Max saved sessions"),
    desc: t("Older sessions are removed when this limit is exceeded."),
    placeholder: "50",
    getValue: () => plugin.settings.historyMaxSessions,
    setValue: (v) => {
      plugin.settings.historyMaxSessions = v;
    },
    fallback: 50,
    min: SETTING_BOUNDS.historyMaxSessions.min,
    max: SETTING_BOUNDS.historyMaxSessions.max,
    onScheduleSave: () => plugin.scheduleSaveSettings(),
  });

  const MB = 1024 * 1024;
  addClampedIntSetting(containerEl, {
    name: t("Max history size (MB)"),
    desc: t(
      "Oldest sessions are dropped when the saved history grows " +
        "beyond this size."
    ),
    placeholder: "5",
    getValue: () => Math.round(plugin.settings.historyMaxBytes / MB),
    setValue: (mb) => {
      plugin.settings.historyMaxBytes = mb * MB;
    },
    fallback: 5,
    min: Math.round(SETTING_BOUNDS.historyMaxBytes.min / MB),
    max: Math.round(SETTING_BOUNDS.historyMaxBytes.max / MB),
    onScheduleSave: () => plugin.scheduleSaveSettings(),
  });

  new Setting(containerEl).setName(t("Document conversion")).setHeading();

  new Setting(containerEl)
    .setName(t("Convert documents with anydoc"))
    .setDesc(
      t(
        "Run anydoc on attached documents (PDF, Word, Excel, etc.) and " +
          "attach them as Markdown instead of the original file."
      )
    )
    .addToggle((toggle) =>
      toggle
        .setValue(plugin.settings.anydocEnabled)
        .onChange(async (value) => {
          plugin.settings.anydocEnabled = value;
          await plugin.saveSettings();
          redisplay();
        })
    );

  new Setting(containerEl)
    .setName(t("Anydoc binary path"))
    .setDesc(
      t(
        "Command or full path to the anydoc executable " +
          "(npm install -g @firecrawl/anydoc)."
      )
    )
    .addText((text) =>
      text
        .setPlaceholder("anydoc")
        .setValue(plugin.settings.anydocBinary)
        .onChange((value) => {
          plugin.settings.anydocBinary = value.trim() || "anydoc";
          for (const p of plugin.registry.getAll()) {
            p.invalidateBinaryCache?.();
          }
          plugin.scheduleSaveSettings();
        })
    );

  new Setting(containerEl)
    .setName(t("Send documents to hosted OCR"))
    .setDesc(
      t(
        "Upload scanned documents to the external Firecrawl Parse " +
          "service. Only enable this if you accept that the document " +
          "contents leave your machine."
      )
    )
    .setDisabled(!plugin.settings.anydocEnabled)
    .addToggle((toggle) =>
      toggle
        .setValue(plugin.settings.anydocHostedOcr)
        .setDisabled(!plugin.settings.anydocEnabled)
        .onChange(async (value) => {
          plugin.settings.anydocHostedOcr = value;
          await plugin.saveSettings();
        })
    );

  addClampedIntSetting(containerEl, {
    name: t("Max attachment size (MB)"),
    desc: t(
      "When anydoc fails to convert a document, files larger than this " +
        "are not attached to the request, to avoid storing unusable " +
        "copies in the database."
    ),
    placeholder: "20",
    getValue: () => plugin.settings.maxAttachMB,
    setValue: (v) => {
      plugin.settings.maxAttachMB = v;
    },
    fallback: 20,
    min: SETTING_BOUNDS.maxAttachMB.min,
    max: SETTING_BOUNDS.maxAttachMB.max,
    onScheduleSave: () => plugin.scheduleSaveSettings(),
  });

  if (activeDesc.supportsDbCleanup && activeProvider.pruneOversizedParts) {
    new Setting(containerEl)
      .setName(t("Database self-cleanup"))
      .setDesc(
        t(
          "Automatic cleanup on startup is disabled. Use the button below " +
            "to remove oversized file attachments from the OpenCode " +
            "database. Only attachments older than the minimum age and " +
            "larger than the max size are removed; conversation text is " +
            "never touched."
        )
      )
      .setHeading();

    addClampedIntSetting(containerEl, {
      name: t("Max part size (MB)"),
      desc: t(
        "File attachments larger than this (in the database) are removed."
      ),
      placeholder: "5",
      getValue: () => plugin.settings.dbCleanupMaxMB,
      setValue: (v) => {
        plugin.settings.dbCleanupMaxMB = v;
      },
      fallback: 5,
      min: SETTING_BOUNDS.dbCleanupMaxMB.min,
      max: SETTING_BOUNDS.dbCleanupMaxMB.max,
      onScheduleSave: () => plugin.scheduleSaveSettings(),
    });

    addClampedIntSetting(containerEl, {
      name: t("Minimum age (days)"),
      desc: t(
        "Only attachments older than this are removed, " +
          "so recent files stay available."
      ),
      placeholder: "7",
      getValue: () => plugin.settings.dbCleanupAgeDays,
      setValue: (v) => {
        plugin.settings.dbCleanupAgeDays = v;
      },
      fallback: 7,
      min: SETTING_BOUNDS.dbCleanupAgeDays.min,
      max: SETTING_BOUNDS.dbCleanupAgeDays.max,
      onScheduleSave: () => plugin.scheduleSaveSettings(),
    });

    new Setting(containerEl)
      .setName(t("Run cleanup now"))
      .setDesc(
        t("Remove oversized file attachments immediately, regardless of age.")
      )
      .addButton((btn) =>
        btn.setButtonText(t("Cleanup")).onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText(t("Cleaning..."));
          try {
            await activeProvider.pruneOversizedParts?.(true, true);
            new Notice(t("Cleanup done."));
          } catch (e) {
            new Notice(`${t("Error:")} ${redact((e as Error).message)}`);
          } finally {
            btn.setDisabled(false);
            btn.setButtonText(t("Cleanup"));
          }
        })
      );
  }
}
