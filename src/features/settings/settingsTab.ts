import { App, PluginSettingTab } from "obsidian";
import type VaultAgentsPlugin from "../../main";
import {
  renderAgentSettingsSection,
  type SettingsRenderContext,
} from "./agentSection";
import { renderGeneralSettingsSections } from "./generalSection";
import { renderPromptsSettingsSection } from "./promptsSection";

export class VaultAgentsSettingTab extends PluginSettingTab {
  plugin: VaultAgentsPlugin;

  constructor(app: App, plugin: VaultAgentsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const ctx: SettingsRenderContext = {
      app: this.app,
      plugin: this.plugin,
      containerEl,
      redisplay: () => this.display(),
    };

    const activeProvider = renderAgentSettingsSection(ctx);
    renderGeneralSettingsSections(ctx, activeProvider);
    renderPromptsSettingsSection(ctx);
  }

  hide(): void {
    void this.plugin.flushPendingSave();
  }
}
