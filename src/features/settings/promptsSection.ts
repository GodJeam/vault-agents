import { Setting } from "obsidian";
import { PromptModal } from "../../shared/modals";
import type { SettingsRenderContext } from "./agentSection";

function openPromptEditor(ctx: SettingsRenderContext, index: number): void {
  const { app, plugin, redisplay } = ctx;
  const prompts = plugin.settings.prompts ?? [];
  const existing = index >= 0 ? prompts[index] : null;
  new PromptModal(
    app,
    plugin,
    existing ? existing.name : "",
    existing ? existing.text : "",
    (name, text) => {
      if (existing) {
        existing.name = name;
        existing.text = text;
      } else {
        prompts.push({ name, text });
      }
      void plugin.saveSettings();
      redisplay();
    }
  ).open();
}

/**
 * Render the reusable prompt templates CRUD section.
 */
export function renderPromptsSettingsSection(ctx: SettingsRenderContext): void {
  const { plugin, containerEl, redisplay } = ctx;
  const t = (s: string) => plugin.t(s);

  new Setting(containerEl)
    .setName(t("Prompt templates"))
    .setDesc(
      t(
        "Save reusable prompt templates. In the chat, type /prompt " +
          "to quickly insert them into the composer."
      )
    )
    .setHeading();

  const prompts = plugin.settings.prompts ?? [];
  for (let i = 0; i < prompts.length; i++) {
    const p = prompts[i];
    const desc = p.text.length > 90 ? p.text.slice(0, 87) + "…" : p.text;
    const s = new Setting(containerEl)
      .setName(p.name || t("(untitled)"))
      .setDesc(desc);
    s.addButton((b) =>
      b.setButtonText(t("Edit")).onClick(() => openPromptEditor(ctx, i))
    );
    s.addButton((b) =>
      b
        .setButtonText(t("Delete"))
        .setWarning()
        .onClick(async () => {
          prompts.splice(i, 1);
          plugin.settings.prompts = prompts;
          await plugin.saveSettings();
          redisplay();
        })
    );
  }
  new Setting(containerEl).addButton((b) =>
    b
      .setButtonText(t("Add prompt"))
      .setCta()
      .onClick(() => openPromptEditor(ctx, -1))
  );
}
