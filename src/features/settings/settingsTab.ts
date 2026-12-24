import { App, PluginSettingTab } from "obsidian";
import type VaultAgentsPlugin from "../../main";
import { renderConduitColorLogo } from "../../shared/agentIcons";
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

    const header = containerEl.createDiv({ cls: "va-settings-brand" });
    const logoEl = header.createDiv({ cls: "va-settings-brand-logo" });
    renderConduitColorLogo(logoEl);

    const meta = header.createDiv({ cls: "va-settings-brand-meta" });
    const titleRow = meta.createDiv({ cls: "va-settings-brand-title-row" });
    titleRow.createSpan({ text: "Conduit", cls: "va-settings-brand-name" });
    titleRow.createSpan({
      text: `v${this.plugin.manifest.version}`,
      cls: "va-settings-brand-version",
    });
    meta.createDiv({
      text: this.plugin.t(
        "Connect local AI CLI agents directly to your notes."
      ),
      cls: "va-settings-brand-tagline",
    });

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
