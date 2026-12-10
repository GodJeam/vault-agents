import { App, Notice } from "obsidian";
import type VaultAgentsPlugin from "../../main";
import type { AgentProvider } from "../../core/provider";
import type { EngineType } from "../../core/types";
import { redact } from "../../core/redact";
import { ConfirmModal, RenameModal } from "../../shared/modals";
import { invalidateSessionListCache } from "./sessionControls";

/**
 * Toggle pin state for a session and notify the view to refresh its toolbar.
 */
export function toggleSessionPin(
  plugin: VaultAgentsPlugin,
  sessionId: string,
  onUpdated: () => void
): void {
  if (!sessionId) {
    new Notice(plugin.t("Select a session to pin."));
    return;
  }
  const pinned = plugin.settings.pinned ?? [];
  const idx = pinned.indexOf(sessionId);
  if (idx >= 0) pinned.splice(idx, 1);
  else pinned.push(sessionId);
  plugin.settings.pinned = pinned;
  void plugin.saveSettings(false);
  onUpdated();
  const msg =
    idx >= 0 ? plugin.t("Session unpinned.") : plugin.t("Session pinned.");
  new Notice(msg);
}

/**
 * Prompt the user to rename the active session both locally and in the provider.
 */
export function renameSessionWithModal(
  app: App,
  plugin: VaultAgentsPlugin,
  sessionId: string,
  currentLabel: string,
  engine: EngineType,
  runner: AgentProvider,
  onRenamed: () => void
): void {
  if (!sessionId) {
    new Notice(plugin.t("Select a session to rename."));
    return;
  }
  new RenameModal(app, plugin, currentLabel, (newTitle) => {
    void (async () => {
      if (!plugin.settings.sessionTitles) {
        plugin.settings.sessionTitles = {};
      }
      plugin.settings.sessionTitles[sessionId] = newTitle;
      try {
        await runner.renameSession(sessionId, newTitle);
      } catch (e) {
        console.debug("[vault-agents] remote renameSession failed:", redact(e));
      }
      await plugin.saveSettings(false);
      invalidateSessionListCache(plugin, engine);
      onRenamed();
      new Notice(plugin.t("Session renamed."));
    })();
  }).open();
}

/**
 * Prompt the user for confirmation and delete the active session and its history.
 */
export function deleteSessionWithModal(
  app: App,
  plugin: VaultAgentsPlugin,
  sessionId: string,
  currentLabel: string,
  runner: AgentProvider,
  onDeleted: (deletedId: string) => Promise<void>
): void {
  if (!sessionId) {
    new Notice(plugin.t("Select a session to delete."));
    return;
  }
  const confirmTpl = plugin.t(
    'Do you want to delete the session "$1"? ' +
      "The history saved in Obsidian will also be removed."
  );
  new ConfirmModal(
    app,
    plugin,
    plugin.t("Delete session"),
    confirmTpl.replace("$1", currentLabel),
    plugin.t("Delete"),
    () => {
      void (async () => {
        try {
          await runner.deleteSession(sessionId);
        } catch (e) {
          new Notice(`${plugin.t("Error:")} ${redact((e as Error).message)}`);
        }
        await plugin.deleteHistory(sessionId);
        const pinned = plugin.settings.pinned ?? [];
        const pi = pinned.indexOf(sessionId);
        if (pi >= 0) pinned.splice(pi, 1);
        plugin.settings.pinned = pinned;
        if (plugin.settings.sessionEngines) {
          delete plugin.settings.sessionEngines[sessionId];
        }
        if (plugin.settings.sessionTitles) {
          delete plugin.settings.sessionTitles[sessionId];
        }
        invalidateSessionListCache(plugin, runner.id);
        await onDeleted(sessionId);
        new Notice(plugin.t("Session deleted."));
      })();
    }
  ).open();
}

/**
 * Format token usage and cost summary for the stats bar and assistant footers.
 */
export function formatTokenSummary(
  plugin: VaultAgentsPlugin,
  total: number,
  input: number,
  output: number,
  cost: number | undefined,
  engine: EngineType
): string {
  const locale = plugin.settings.language === "it" ? "it-IT" : "en-US";
  const tokLbl = plugin.t("Token:");
  const inLbl = plugin.t("in");
  const outLbl = plugin.t("out");
  const totStr = total.toLocaleString(locale);
  const inStr = input.toLocaleString(locale);
  const outStr = output.toLocaleString(locale);
  const parts = [
    `${tokLbl} ${totStr} (${inStr} ${inLbl} / ${outStr} ${outLbl})`,
  ];
  const provider = plugin.registry.get(engine);
  if (provider?.included) {
    const inc = plugin.t("included");
    parts.push(provider.costNote ? `(${provider.costNote})` : `(${inc})`);
  } else if (typeof cost === "number" && cost > 0) {
    parts.push(`${plugin.t("Cost:")} ${cost.toFixed(4)} $`);
  }
  return parts.join(" · ");
}
