import type { ProviderEffortConfig } from "./provider";
import type {
  EngineConfig,
  EngineType,
  ModelCatalogEntry,
} from "./types";

const BUILTIN_EFFORT_CONFIGS: Record<string, ProviderEffortConfig> = {
  antigravity: {
    mode: "model-suffix",
    optionKey: "effort",
    defaultEffort: "high",
    defaultEfforts: ["low", "medium", "high", "xhigh", "max"],
    lockedModelPattern: /orchestrator/i,
  },
  opencode: {
    mode: "hash-variant",
  },
  hermes: {
    mode: "option",
    optionKey: "reasoning",
    defaultEfforts: ["low", "medium", "high"],
  },
  pi: {
    mode: "option",
    optionKey: "thinking",
    defaultEfforts: ["off", "minimal", "low", "medium", "high", "xhigh"],
    respectEmptyCatalogEfforts: true,
  },
  codex: {
    mode: "option",
    optionKey: "reasoningEffort",
    defaultEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
};

export function resolveEffortConfig(
  engine: EngineType,
  explicit?: ProviderEffortConfig
): ProviderEffortConfig {
  if (explicit) return explicit;
  return (
    BUILTIN_EFFORT_CONFIGS[engine] ?? {
      mode: "option",
      optionKey: "thinking",
      defaultEfforts: ["off", "minimal", "low", "medium", "high", "xhigh"],
      respectEmptyCatalogEfforts: true,
    }
  );
}

export const MODEL_CACHE_TTL_MS = 6 * 3600 * 1000;

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
};

const EFFORT_LABEL_KEYS: Record<string, string> = {
  "": "Default",
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;
const LABEL_EFFORT_PARENS_RE = /\s*\((?:low|medium|high|xhigh|extra high|max)\)\s*$/i;

export function sortEfforts(efforts: Iterable<string>): string[] {
  const unique = Array.from(
    new Set(
      Array.from(efforts)
        .map((e) => e.trim())
        .filter(Boolean)
    )
  );
  return unique.sort((a, b) => {
    const ra = EFFORT_RANK[a.toLowerCase()] ?? 99;
    const rb = EFFORT_RANK[b.toLowerCase()] ?? 99;
    return ra - rb || a.localeCompare(b);
  });
}

export function formatEffortLabel(
  effort: string,
  t: (s: string) => string
): string {
  const norm = (effort || "").trim().toLowerCase();
  const key = EFFORT_LABEL_KEYS[norm];
  if (key) return t(key);
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function formatContextBadge(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    const rounded = Math.round(m * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}M` : `${rounded}M`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K`;
  }
  return String(tokens);
}

/**
 * Produce a clean human-readable display name for a model ID when no explicit
 * label was returned by the CLI.
 */
export function prettifyModelId(id: string): string {
  const clean = (id || "").trim();
  if (!clean) return "";
  if (clean === "gemini-pro-orchestrator") return "Orchestrator (Carbon)";
  const orchMatch = clean.match(/^gemini-pro-orchestrator-(.+)$/i);
  if (orchMatch) {
    const tier =
      orchMatch[1].charAt(0).toUpperCase() + orchMatch[1].slice(1).toLowerCase();
    return `Orchestrator (${tier})`;
  }
  const slashIdx = clean.indexOf("/");
  const base = slashIdx > 0 ? clean.slice(slashIdx + 1) : clean;
  // Convert `claude-opus-5-5` -> `Claude Opus 5.5`
  const versionFixed = base.replace(/-(\d+)-(\d+)(?=$|-)/g, " $1.$2");
  return versionFixed
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "gpt") return "GPT";
      if (lower === "oss") return "OSS";
      if (lower === "glm") return "GLM";
      if (lower === "vl") return "VL";
      if (lower === "deepseek") return "DeepSeek";
      if (/^v\d/.test(lower)) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

/**
 * Group Antigravity's flat effort-suffixed model IDs (`gemini-4-neon-low`,
 * `gemini-4-neon-high`, ...) into one clean base-model entry per model family,
 * and place orchestrators in their own group with no effort options.
 */
export function groupAntigravityCatalog(
  rawEntries: Array<{ id: string; label?: string; contextLimit?: number }>
): ModelCatalogEntry[] {
  const byBase = new Map<
    string,
    {
      entry: ModelCatalogEntry;
      efforts: Set<string>;
      effortModelIds: Record<string, string>;
    }
  >();

  for (const raw of rawEntries) {
    const rawId = (raw.id || "").trim();
    if (!rawId) continue;

    const isOrchestrator = /orchestrator/i.test(rawId);
    const suffixMatch = !isOrchestrator ? rawId.match(EFFORT_SUFFIX_RE) : null;
    const baseId = suffixMatch ? suffixMatch[1] : rawId;
    const effort = suffixMatch ? suffixMatch[2].toLowerCase() : "";

    const cleanedLabel = raw.label
      ? raw.label.replace(LABEL_EFFORT_PARENS_RE, "").trim()
      : "";
    const label = cleanedLabel || prettifyModelId(baseId);
    const group = isOrchestrator ? "Orchestrators" : "Models";

    let bucket = byBase.get(baseId);
    if (!bucket) {
      bucket = {
        entry: {
          id: baseId,
          label,
          group,
          efforts: [],
          ...(raw.contextLimit && raw.contextLimit > 0
            ? { contextLimit: raw.contextLimit }
            : {}),
        },
        efforts: new Set<string>(),
        effortModelIds: {},
      };
      byBase.set(baseId, bucket);
    } else if (cleanedLabel && bucket.entry.label === prettifyModelId(baseId)) {
      bucket.entry.label = cleanedLabel;
    }

    if (effort) {
      bucket.efforts.add(effort);
      bucket.effortModelIds[effort] = rawId;
    }
  }

  const models: ModelCatalogEntry[] = [];
  const orchestrators: ModelCatalogEntry[] = [];
  for (const { entry, efforts, effortModelIds } of byBase.values()) {
    const sorted = sortEfforts(efforts);
    entry.efforts = sorted;
    if (Object.keys(effortModelIds).length > 0) {
      entry.effortModelIds = effortModelIds;
    }
    if (entry.group === "Orchestrators") orchestrators.push(entry);
    else models.push(entry);
  }
  return [...models, ...orchestrators];
}

export function buildGenericCatalog(
  models: string[],
  opts: {
    defaultEfforts?: string[];
    labels?: Map<string, string>;
    contextLimits?: Map<string, number>;
    effortsByModel?: Map<string, string[]>;
  } = {}
): ModelCatalogEntry[] {
  const seen = new Set<string>();
  const out: ModelCatalogEntry[] = [];
  for (const raw of models) {
    const id = (raw || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const slash = id.indexOf("/");
    const group = slash > 0 ? id.slice(0, slash) : "Models";
    const explicitLabel = opts.labels?.get(id);
    const shortId = slash > 0 ? id.slice(slash + 1) : id;
    const label = explicitLabel || shortId;
    const ctx = opts.contextLimits?.get(id);
    const efforts = opts.effortsByModel?.has(id)
      ? sortEfforts(opts.effortsByModel.get(id) ?? [])
      : opts.defaultEfforts
        ? sortEfforts(opts.defaultEfforts)
        : undefined;
    out.push({
      id,
      label,
      group,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(ctx && ctx > 0 ? { contextLimit: ctx } : {}),
    });
  }
  return out;
}

export interface ActiveModelState {
  rawModelId: string;
  baseId: string;
  displayLabel: string;
  vendor: string;
  effort: string;
  availableEfforts: string[];
  allowDefaultEffort: boolean;
  supportsEffort: boolean;
  contextLimit?: number;
}

export function pickBestEffort(preferred: string, available: string[]): string {
  if (available.length === 0) return "";
  const norm = (preferred || "").trim().toLowerCase();
  if (norm && available.includes(norm)) return norm;
  if (norm === "max") {
    if (available.includes("xhigh")) return "xhigh";
    if (available.includes("high")) return "high";
  }
  if (norm === "xhigh" && available.includes("high")) {
    return "high";
  }
  for (const fallback of ["high", "medium", "low"]) {
    if (available.includes(fallback)) return fallback;
  }
  return available[0];
}

export function resolveActiveModelState(
  engine: EngineType,
  cfg: EngineConfig,
  defaultModel: string,
  catalog: ModelCatalogEntry[],
  effortConfig?: ProviderEffortConfig
): ActiveModelState {
  const rawModelId = (cfg.model || defaultModel || "").trim();
  const strategy = resolveEffortConfig(engine, effortConfig);

  if (strategy.mode === "model-suffix") {
    const optionKey = strategy.optionKey || "effort";
    const defaultEff = strategy.defaultEffort || "high";
    const fallbackEfforts = strategy.defaultEfforts ?? [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ];
    const isLocked = Boolean(strategy.lockedModelPattern?.test(rawModelId));
    const suffixMatch = !isLocked ? rawModelId.match(EFFORT_SUFFIX_RE) : null;
    const baseId = suffixMatch ? suffixMatch[1] : rawModelId;
    const encodedEffort = suffixMatch ? suffixMatch[2].toLowerCase() : "";

    const entry = catalog.find(
      (e) =>
        e.id === baseId ||
        e.id === rawModelId ||
        Boolean(
          e.effortModelIds &&
            Object.values(e.effortModelIds).includes(rawModelId)
        )
    );

    const displayLabel =
      entry?.label || (baseId ? prettifyModelId(baseId) : "");

    if (isLocked || (entry && entry.efforts && entry.efforts.length === 0)) {
      return {
        rawModelId,
        baseId: entry?.id || baseId,
        displayLabel,
        vendor: "",
        effort: "",
        availableEfforts: [],
        allowDefaultEffort: false,
        supportsEffort: false,
        contextLimit: entry?.contextLimit,
      };
    }

    if (entry && entry.efforts && entry.efforts.length > 0) {
      const eff =
        encodedEffort ||
        pickBestEffort(cfg.options[optionKey] || defaultEff, entry.efforts);
      return {
        rawModelId,
        baseId: entry.id,
        displayLabel,
        vendor: "",
        effort: eff,
        availableEfforts: entry.efforts,
        allowDefaultEffort: false,
        supportsEffort: true,
        contextLimit: entry.contextLimit,
      };
    }

    if (encodedEffort) {
      return {
        rawModelId,
        baseId,
        displayLabel,
        vendor: "",
        effort: encodedEffort,
        availableEfforts: ["low", "medium", "high", "xhigh"],
        allowDefaultEffort: false,
        supportsEffort: true,
      };
    }

    return {
      rawModelId,
      baseId,
      displayLabel,
      vendor: "",
      effort: (cfg.options[optionKey] || "").toLowerCase(),
      availableEfforts: fallbackEfforts,
      allowDefaultEffort: true,
      supportsEffort: Boolean(baseId),
    };
  }

  if (strategy.mode === "hash-variant") {
    const hashIdx = rawModelId.indexOf("#");
    const baseId = hashIdx >= 0 ? rawModelId.slice(0, hashIdx) : rawModelId;
    const variant = hashIdx >= 0 ? rawModelId.slice(hashIdx + 1) : "";
    const entry = catalog.find((e) => e.id === baseId);
    const slashIdx = baseId.indexOf("/");
    const vendor = slashIdx > 0 ? baseId.slice(0, slashIdx) : "";
    const shortId = slashIdx > 0 ? baseId.slice(slashIdx + 1) : baseId;
    const availableEfforts = entry?.efforts ?? [];

    return {
      rawModelId,
      baseId,
      displayLabel: entry?.label || shortId,
      vendor,
      effort: variant,
      availableEfforts,
      allowDefaultEffort: true,
      supportsEffort: availableEfforts.length > 0 || Boolean(variant),
      contextLimit: entry?.contextLimit,
    };
  }

  const entry = catalog.find((e) => e.id === rawModelId);
  const slashIdx = rawModelId.indexOf("/");
  const vendor = slashIdx > 0 ? rawModelId.slice(0, slashIdx) : "";
  const shortId = slashIdx > 0 ? rawModelId.slice(slashIdx + 1) : rawModelId;

  if (strategy.mode === "none") {
    return {
      rawModelId,
      baseId: rawModelId,
      displayLabel: entry?.label || shortId,
      vendor,
      effort: "",
      availableEfforts: [],
      allowDefaultEffort: false,
      supportsEffort: false,
      contextLimit: entry?.contextLimit,
    };
  }

  const optionKey = strategy.optionKey || "thinking";
  const explicitlyDisabled = Boolean(
    strategy.respectEmptyCatalogEfforts &&
      entry &&
      entry.efforts &&
      entry.efforts.length === 0
  );
  const availableEfforts = explicitlyDisabled
    ? []
    : entry?.efforts && entry.efforts.length > 0
      ? entry.efforts
      : strategy.defaultEfforts ?? [];

  return {
    rawModelId,
    baseId: rawModelId,
    displayLabel: entry?.label || shortId,
    vendor,
    effort: (cfg.options[optionKey] || "").toLowerCase(),
    availableEfforts,
    allowDefaultEffort: true,
    supportsEffort: availableEfforts.length > 0,
    contextLimit: entry?.contextLimit,
  };
}

/**
 * Apply a chosen base model entry to `cfg`, preserving or clamping the user's
 * current effort level cleanly and omitting effort for effortless models
 * (such as Antigravity orchestrators).
 */
export function applyBaseModelChoice(
  engine: EngineType,
  cfg: EngineConfig,
  entry: ModelCatalogEntry,
  effortConfig?: ProviderEffortConfig
): { rawModelId: string; effort: string } {
  if (!entry.id) {
    cfg.model = "";
    return { rawModelId: "", effort: "" };
  }

  const strategy = resolveEffortConfig(engine, effortConfig);

  if (strategy.mode === "model-suffix") {
    const optionKey = strategy.optionKey || "effort";
    const defaultEff = strategy.defaultEffort || "high";
    const prevMatch = (cfg.model || "").match(EFFORT_SUFFIX_RE);
    const prevEffort =
      (prevMatch ? prevMatch[2].toLowerCase() : "") ||
      (cfg.options[optionKey] || "").toLowerCase() ||
      defaultEff;

    const efforts = entry.efforts ?? [];
    if (efforts.length === 0) {
      cfg.model = entry.id;
      return { rawModelId: entry.id, effort: "" };
    }
    const chosenEffort = pickBestEffort(prevEffort, efforts);
    const fullId =
      entry.effortModelIds?.[chosenEffort] || `${entry.id}-${chosenEffort}`;
    cfg.model = fullId;
    cfg.options[optionKey] = chosenEffort;
    return { rawModelId: fullId, effort: chosenEffort };
  }

  if (strategy.mode === "hash-variant") {
    const hashIdx = (cfg.model || "").indexOf("#");
    const prevVariant = hashIdx >= 0 ? cfg.model.slice(hashIdx + 1) : "";
    const keepVariant =
      prevVariant && entry.efforts?.includes(prevVariant) ? prevVariant : "";
    const fullId = keepVariant ? `${entry.id}#${keepVariant}` : entry.id;
    cfg.model = fullId;
    return { rawModelId: fullId, effort: keepVariant };
  }

  cfg.model = entry.id;
  if (strategy.mode === "none") {
    return { rawModelId: entry.id, effort: "" };
  }
  const optionKey = strategy.optionKey || "thinking";
  return { rawModelId: entry.id, effort: cfg.options[optionKey] || "" };
}

/**
 * Apply a chosen effort level independently of the model picker.
 */
export function applyEffortChoice(
  engine: EngineType,
  cfg: EngineConfig,
  defaultModel: string,
  newEffort: string,
  catalog: ModelCatalogEntry[],
  effortConfig?: ProviderEffortConfig
): void {
  const cleanEffort = (newEffort || "").trim();
  const strategy = resolveEffortConfig(engine, effortConfig);
  const state = resolveActiveModelState(
    engine,
    cfg,
    defaultModel,
    catalog,
    strategy
  );

  if (strategy.mode === "model-suffix") {
    if (!state.supportsEffort) return;
    const optionKey = strategy.optionKey || "effort";
    const entry = catalog.find((e) => e.id === state.baseId);
    cfg.options[optionKey] = cleanEffort;
    if (entry && entry.efforts && entry.efforts.length > 0 && cleanEffort) {
      const clamped = pickBestEffort(cleanEffort, entry.efforts);
      cfg.options[optionKey] = clamped;
      cfg.model =
        entry.effortModelIds?.[clamped] || `${entry.id}-${clamped}`;
    } else if (EFFORT_SUFFIX_RE.test(state.rawModelId) && cleanEffort) {
      cfg.model = `${state.baseId}-${cleanEffort}`;
    }
    return;
  }

  if (strategy.mode === "hash-variant") {
    if (!state.baseId) return;
    cfg.model = cleanEffort ? `${state.baseId}#${cleanEffort}` : state.baseId;
    return;
  }

  if (strategy.mode === "option") {
    const optionKey = strategy.optionKey || "thinking";
    cfg.options[optionKey] = cleanEffort;
  }
}
