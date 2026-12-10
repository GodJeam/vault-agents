import { App, Menu, Notice, setIcon } from "obsidian";
import type VaultAgentsPlugin from "../../main";
import type { EngineType } from "../../core/types";
import {
  applyBaseModelChoice,
  applyEffortChoice,
  formatEffortLabel,
  resolveActiveModelState,
} from "../../core/modelCatalog";
import {
  AgentSuggestModal,
  type AgentItem,
} from "../../shared/suggestModals";
import { openProviderModelPicker } from "../../shared/modelPicker";
import { renderAgentIcon } from "../../shared/agentIcons";

export interface SelectorButtonEls {
  agentBtn?: HTMLButtonElement;
  modelBtn?: HTMLButtonElement;
  effortBtn?: HTMLButtonElement;
}

/**
 * Render the Agent, Model, and Effort chips in the chat composer footer.
 */
export function updateSelectorButtons(
  els: SelectorButtonEls,
  plugin: VaultAgentsPlugin,
  engine: EngineType,
  engineLabel: string
): void {
  const provider = plugin.registry.get(engine);
  const shortName = provider?.descriptor.shortName || engine;
  const cfg = plugin.getEngineConfig(engine);
  const catalog = provider ? plugin.getCatalogSnapshot(provider).entries : [];
  const activeState = resolveActiveModelState(
    engine,
    cfg,
    provider?.descriptor.defaultModel || "",
    catalog,
    provider?.descriptor.effortConfig
  );

  if (els.agentBtn) {
    els.agentBtn.empty();
    const iconEl = els.agentBtn.createSpan({ cls: "opencode-chip-icon" });
    renderAgentIcon(iconEl, provider?.descriptor.icon || "bot");
    els.agentBtn.createSpan({
      text: plugin.t(shortName),
      cls: "opencode-chip-text",
    });
    const chevEl = els.agentBtn.createSpan({ cls: "opencode-chip-chevron" });
    setIcon(chevEl, "chevron-down");
    const agentTitle = `${plugin.t("AI Engine")}: ${engineLabel}`;
    els.agentBtn.setAttribute("title", agentTitle);
    els.agentBtn.setAttribute("aria-label", agentTitle);
  }

  if (els.modelBtn) {
    els.modelBtn.empty();
    const iconEl = els.modelBtn.createSpan({ cls: "opencode-chip-icon" });
    const isOrch = /orchestrator/i.test(activeState.baseId);
    setIcon(iconEl, isOrch ? "git-fork" : "cpu");

    if (activeState.vendor) {
      els.modelBtn.createSpan({
        text: activeState.vendor,
        cls: "opencode-chip-vendor",
      });
    }

    const rawLabel = activeState.displayLabel || plugin.t("Default");
    const display =
      rawLabel.length > 26 ? rawLabel.slice(0, 24) + "…" : rawLabel;
    els.modelBtn.createSpan({
      text: display,
      cls: "opencode-chip-text",
    });

    const chevEl = els.modelBtn.createSpan({ cls: "opencode-chip-chevron" });
    setIcon(chevEl, "chevron-down");
    const modelTitle = `${plugin.t("Model")}: ${activeState.rawModelId || plugin.t("(CLI default)")}`;
    els.modelBtn.setAttribute("title", modelTitle);
    els.modelBtn.setAttribute("aria-label", modelTitle);
  }

  if (els.effortBtn) {
    els.effortBtn.empty();
    if (!activeState.supportsEffort) {
      els.effortBtn.addClass("hidden");
    } else {
      els.effortBtn.removeClass("hidden");
      const iconEl = els.effortBtn.createSpan({ cls: "opencode-chip-icon" });
      setIcon(iconEl, "gauge");
      const effLabel = formatEffortLabel(activeState.effort, (s) =>
        plugin.t(s)
      );
      els.effortBtn.createSpan({
        text: effLabel,
        cls: "opencode-chip-text",
      });
      const chevEl = els.effortBtn.createSpan({
        cls: "opencode-chip-chevron",
      });
      setIcon(chevEl, "chevron-down");
      const effTitle = `${plugin.t("Effort")}: ${effLabel}`;
      els.effortBtn.setAttribute("title", effTitle);
      els.effortBtn.setAttribute("aria-label", effTitle);
    }
  }
}

/**
 * Open the native Obsidian context menu for selecting per-model reasoning effort.
 */
export function openEffortMenuForEngine(
  ev: MouseEvent,
  plugin: VaultAgentsPlugin,
  engine: EngineType,
  onApplied: () => void
): void {
  const provider = plugin.registry.resolveProvider(engine);
  const cfg = plugin.getEngineConfig(engine);
  const catalog = plugin.getCatalogSnapshot(provider).entries;
  const state = resolveActiveModelState(
    engine,
    cfg,
    provider.descriptor.defaultModel,
    catalog,
    provider.descriptor.effortConfig
  );
  if (!state.supportsEffort) return;

  const t = (s: string) => plugin.t(s);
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
    void plugin.saveSettings();
    onApplied();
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
        .setChecked(state.effort === level)
        .onClick(() => applyAndSave(level))
    );
  }

  menu.showAtMouseEvent(ev);
}

/**
 * Open the Agent picker modal and notify the caller when an engine is chosen.
 */
export function openAgentPickerModal(
  app: App,
  plugin: VaultAgentsPlugin,
  activeEngine: EngineType,
  onChosen: (item: AgentItem, engineChanged: boolean) => void
): void {
  const providers = plugin.registry.getAll();
  const items: AgentItem[] = providers.map((p) => {
    const cfg = plugin.getEngineConfig(p.id);
    const installed = p.isAvailable ? p.isAvailable() : true;
    return {
      id: p.id,
      shortName: plugin.t(p.descriptor.shortName),
      displayName: plugin.t(p.descriptor.displayName),
      icon: p.descriptor.icon || "bot",
      binary: cfg.binary || p.descriptor.defaultBinary,
      activeModel: cfg.model || p.descriptor.defaultModel || "",
      installed,
      isActive: p.id === activeEngine,
    };
  });

  new AgentSuggestModal(app, plugin, items, (item) => {
    const engineChanged = item.id !== activeEngine;
    plugin.settings.engine = item.id;
    onChosen(item, engineChanged);
    new Notice(
      `${plugin.t("AI Engine")}: ${item.shortName} (${item.activeModel || plugin.t("default")})`
    );
  }).open();
}

/**
 * Open the instant Model picker modal and apply the selected base model cleanly.
 */
export function openModelPickerModal(
  app: App,
  plugin: VaultAgentsPlugin,
  activeEngine: EngineType,
  viewSession: string,
  onApplied: () => void
): void {
  const provider = plugin.registry.resolveProvider(activeEngine);

  openProviderModelPicker(app, plugin, provider, (item) => {
    const cfg = plugin.getEngineConfig(activeEngine);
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
    if (viewSession) {
      if (!plugin.settings.sessionEngines) {
        plugin.settings.sessionEngines = {};
      }
      plugin.settings.sessionEngines[viewSession] = activeEngine;
    }
    void plugin.saveSettings();
    onApplied();
    const shownModel = item.label || item.id;
    const effSuffix = applied.effort
      ? ` · ${formatEffortLabel(applied.effort, (s) => plugin.t(s))}`
      : "";
    const setPrefix = plugin.t("Model set:");
    new Notice(`${setPrefix} ${shownModel}${effSuffix}`);
  });
}
