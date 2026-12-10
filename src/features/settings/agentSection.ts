import { App, Notice, Setting } from "obsidian";
import type VaultAgentsPlugin from "../../main";
import type { AgentProvider } from "../../core/provider";
import type { EngineType } from "../../core/types";
import {
  applyBaseModelChoice,
  applyEffortChoice,
  formatEffortLabel,
  resolveActiveModelState,
} from "../../core/modelCatalog";
import { redact } from "../../core/redact";
import { substitute, type Language } from "../../i18n";
import { openProviderModelPicker } from "../../shared/modelPicker";
import { invalidateSessionListCache } from "../chat/sessionControls";

export interface SettingsRenderContext {
  app: App;
  plugin: VaultAgentsPlugin;
  containerEl: HTMLElement;
  redisplay: () => void;
}

function openProviderModelModal(
  ctx: SettingsRenderContext,
  provider: AgentProvider
): void {
  const { app, plugin, redisplay } = ctx;
  const t = (s: string) => plugin.t(s);
  const cfg = plugin.getEngineConfig(provider.id);

  openProviderModelPicker(app, plugin, provider, async (item) => {
    const entry = item.entry ?? {
      id: item.id,
      label: item.label || item.id,
      efforts: item.efforts,
      contextLimit: item.contextLimit,
    };
    const applied = applyBaseModelChoice(
      provider.id,
      cfg,
      entry,
      provider.descriptor.effortConfig
    );
    await plugin.saveSettings();
    redisplay();
    const shownModel = item.label || item.id;
    const effSuffix = applied.effort
      ? ` · ${formatEffortLabel(applied.effort, t)}`
      : "";
    new Notice(`${t("Model set:")} ${shownModel}${effSuffix}`);
  });
}

/**
 * Render language selector, AI Engine switcher, and active provider settings.
 */
export function renderAgentSettingsSection(
  ctx: SettingsRenderContext
): AgentProvider {
  const { plugin, containerEl, redisplay } = ctx;
  const t = (s: string) => plugin.t(s);

  new Setting(containerEl)
    .setName(t("Language"))
    .setDesc(
      t(
        "Interface language. English is the default. " +
          "Some command names update after reloading Obsidian."
      )
    )
    .addDropdown((dd) =>
      dd
        .addOption("en", t("English"))
        .addOption("it", t("Italian"))
        .setValue(plugin.settings.language)
        .onChange(async (value) => {
          plugin.settings.language = value as Language;
          await plugin.saveSettings();
          new Notice(
            t("Language changed. Reload Obsidian to apply it everywhere.")
          );
          redisplay();
        })
    );

  const descriptors = plugin.registry.getDescriptors();
  const activeProvider = plugin.registry.resolveProvider(
    plugin.settings.engine
  );
  const activeDesc = activeProvider.descriptor;
  const activeCfg = plugin.getEngineConfig(activeDesc.id);

  new Setting(containerEl)
    .setName(t("AI Engine"))
    .setDesc(
      t(
        "Select which AI backend to use. Antigravity connects directly " +
          "to your Google AI Pro subscription with no API key needed."
      )
    )
    .addDropdown((dd) => {
      for (const desc of descriptors) {
        const prov = plugin.registry.get(desc.id);
        const avail = prov?.isAvailable ? prov.isAvailable() : true;
        const prefix = avail ? "● " : "○ ";
        dd.addOption(desc.id, prefix + t(desc.displayName));
      }
      dd.setValue(activeDesc.id);
      dd.onChange(async (value) => {
        plugin.settings.engine = value as EngineType;
        await plugin.saveSettings();
        redisplay();
      });
    });

  const sectionTitle = substitute(
    t("$1 settings"),
    t(activeDesc.displayName)
  );
  new Setting(containerEl).setName(sectionTitle).setHeading();

  const binSetting = new Setting(containerEl)
    .setName(t("Binary path"))
    .setDesc(t(activeDesc.binaryDesc))
    .addText((text) =>
      text
        .setPlaceholder(activeDesc.defaultBinary)
        .setValue(activeCfg.binary)
        .onChange((value) => {
          activeCfg.binary = value.trim() || activeDesc.defaultBinary;
          activeProvider.invalidateBinaryCache?.();
          invalidateSessionListCache(plugin, activeProvider.id);
          plugin.scheduleSaveSettings();
        })
    );

  if (activeCfg.binary && activeCfg.binary !== activeDesc.defaultBinary) {
    binSetting.addExtraButton((btn) =>
      btn
        .setIcon("rotate-ccw")
        .setTooltip(t("Reset to default"))
        .onClick(async () => {
          activeCfg.binary = activeDesc.defaultBinary;
          activeProvider.invalidateBinaryCache?.();
          invalidateSessionListCache(plugin, activeProvider.id);
          await plugin.saveSettings();
          redisplay();
        })
    );
  }

  const catalogSnapshot = plugin.getCatalogSnapshot(activeProvider).entries;
  const activeModelState = resolveActiveModelState(
    activeDesc.id,
    activeCfg,
    activeDesc.defaultModel,
    catalogSnapshot,
    activeDesc.effortConfig
  );
  const curModel = activeModelState.rawModelId;
  const defaultLabel = substitute(
    t("(default from $1)"),
    activeDesc.shortName
  );
  const badgeText = activeModelState.displayLabel
    ? activeModelState.supportsEffort && activeModelState.effort
      ? `${activeModelState.displayLabel} (${formatEffortLabel(activeModelState.effort, t)})`
      : activeModelState.displayLabel
    : defaultLabel;

  const modelSetting = new Setting(containerEl)
    .setName(t("Model"))
    .setDesc(t(activeDesc.modelDesc));

  const badgeEl = modelSetting.controlEl.createSpan({
    cls: "opencode-settings-model-badge" + (curModel ? "" : " is-default"),
    text: badgeText,
  });
  badgeEl.setAttribute("title", curModel || defaultLabel);

  modelSetting.addButton((btn) =>
    btn
      .setButtonText(t("Select model..."))
      .setCta()
      .onClick(() => openProviderModelModal(ctx, activeProvider))
  );

  if (activeCfg.model && activeCfg.model !== activeDesc.defaultModel) {
    modelSetting.addExtraButton((btn) =>
      btn
        .setIcon("rotate-ccw")
        .setTooltip(t("Reset to default"))
        .onClick(async () => {
          activeCfg.model = activeDesc.defaultModel;
          await plugin.saveSettings();
          redisplay();
        })
    );
  }

  for (const opt of activeDesc.options) {
    const setting = new Setting(containerEl)
      .setName(t(opt.label))
      .setDesc(t(opt.desc));
    if (opt.type === "select" && opt.choices) {
      setting.addDropdown((dd) => {
        for (const ch of opt.choices!) {
          dd.addOption(ch.value, t(ch.label));
        }
        dd.setValue(activeCfg.options[opt.key] || opt.default);
        dd.onChange(async (val) => {
          if (
            activeDesc.effortConfig?.optionKey &&
            opt.key === activeDesc.effortConfig.optionKey
          ) {
            applyEffortChoice(
              activeDesc.id,
              activeCfg,
              activeDesc.defaultModel,
              val,
              catalogSnapshot,
              activeDesc.effortConfig
            );
            await plugin.saveSettings();
            if (activeDesc.effortConfig.mode === "model-suffix") {
              redisplay();
            }
            return;
          }
          activeCfg.options[opt.key] = val;
          await plugin.saveSettings();
        });
      });
    } else {
      setting.addText((text) =>
        text
          .setPlaceholder(opt.placeholder ? t(opt.placeholder) : "")
          .setValue(activeCfg.options[opt.key] ?? opt.default)
          .onChange((value) => {
            activeCfg.options[opt.key] = value.trim();
            plugin.scheduleSaveSettings();
          })
      );
    }
  }

  const testDesc = substitute(
    t("Run '$1 --version' to verify the binary is reachable."),
    activeDesc.defaultBinary
  );
  const foundPrefix = substitute(t("$1 found:"), t(activeDesc.shortName));

  new Setting(containerEl)
    .setName(t("Test connection"))
    .setDesc(testDesc)
    .addButton((btn) =>
      btn.setButtonText(t("Test")).onClick(async () => {
        btn.setDisabled(true);
        btn.setButtonText(t("Testing..."));
        try {
          const version = await activeProvider.getVersion();
          new Notice(`${foundPrefix} ${version}`);
        } catch (e) {
          new Notice(`${t("Error:")} ${redact((e as Error).message)}`);
        } finally {
          btn.setDisabled(false);
          btn.setButtonText(t("Test"));
        }
      })
    );

  return activeProvider;
}
