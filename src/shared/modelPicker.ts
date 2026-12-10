import type { App } from "obsidian";
import type VaultAgentsPlugin from "../main";
import type { AgentProvider } from "../core/provider";
import type { ModelCatalogEntry } from "../core/types";
import {
  buildGenericCatalog,
  resolveActiveModelState,
} from "../core/modelCatalog";
import { substitute } from "../i18n";
import { ModelSuggestModal, type ModelItem } from "./suggestModals";

export function buildModelItemsFromCatalog(
  plugin: VaultAgentsPlugin,
  provider: AgentProvider,
  entries: ModelCatalogEntry[]
): ModelItem[] {
  const t = (s: string) => plugin.t(s);
  const desc = provider.descriptor;
  const cfg = plugin.getEngineConfig(desc.id);
  const activeState = resolveActiveModelState(
    desc.id,
    cfg,
    desc.defaultModel,
    entries,
    desc.effortConfig
  );
  const providerLabel = provider.costNote || t(desc.shortName);
  const items: ModelItem[] = [];
  const seen = new Set<string>();

  if (!desc.defaultModel) {
    items.push({
      id: "",
      label: substitute(t("(default from $1)"), desc.shortName),
      engine: desc.id,
      provider: providerLabel,
      entry: { id: "", label: "" },
      isActive: activeState.baseId === "",
      isDefault: true,
    });
    seen.add("");
  }

  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    items.push({
      id: entry.id,
      label: entry.label,
      engine: desc.id,
      provider: providerLabel,
      group: entry.group,
      contextLimit: entry.contextLimit,
      efforts: entry.efforts,
      entry,
      isActive: entry.id === activeState.baseId,
    });
  }

  // If the user configured a custom model ID not in the catalog, still surface it
  if (activeState.baseId && !seen.has(activeState.baseId)) {
    items.unshift({
      id: activeState.baseId,
      label: activeState.displayLabel || activeState.baseId,
      engine: desc.id,
      provider: providerLabel,
      entry: { id: activeState.baseId, label: activeState.displayLabel || activeState.baseId },
      isActive: true,
    });
  }

  return items;
}

async function fetchFreshCatalog(
  plugin: VaultAgentsPlugin,
  provider: AgentProvider,
  forceRefresh: boolean
): Promise<ModelCatalogEntry[]> {
  let entries: ModelCatalogEntry[] = [];
  if (provider.listModelCatalog) {
    entries = await provider.listModelCatalog(forceRefresh);
  } else {
    const raw = await provider.listModels(forceRefresh);
    entries = buildGenericCatalog(raw);
  }
  if (entries.length > 0) {
    plugin.saveModelCatalog(provider, entries);
  }
  return entries;
}

/**
 * Open the Model picker instantaneously using cached/fallback models and, if
 * stale or empty, refresh from the CLI in the background without blocking UI.
 */
export function openProviderModelPicker(
  app: App,
  plugin: VaultAgentsPlugin,
  provider: AgentProvider,
  onPick: (item: ModelItem) => void | Promise<void>
): void {
  const { entries: initialEntries, isFresh } =
    plugin.getCatalogSnapshot(provider);
  const initialItems = buildModelItemsFromCatalog(
    plugin,
    provider,
    initialEntries
  );

  const modal = new ModelSuggestModal(
    app,
    plugin,
    initialItems,
    provider.id,
    (item) => {
      void onPick(item);
    },
    async () => {
      const fresh = await fetchFreshCatalog(plugin, provider, true);
      return buildModelItemsFromCatalog(plugin, provider, fresh);
    }
  );

  modal.open();

  if (!isFresh) {
    modal.setLoading(true);
    void fetchFreshCatalog(plugin, provider, false)
      .then((fresh) => {
        if (fresh.length > 0) {
          modal.setItems(buildModelItemsFromCatalog(plugin, provider, fresh));
        }
      })
      .catch(() => {
        // Keep cached/fallback items silently on background refresh failure
      })
      .finally(() => {
        modal.setLoading(false);
      });
  }
}
