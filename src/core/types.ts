import type { Language } from "../i18n";

export type EngineType = string;

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface EngineConfig {
  binary: string;
  model: string;
  options: Record<string, string>;
}

export interface RunRequest {
  prompt: string;
  fileAttachments: string[];
  sessionId?: string;
  cwd?: string;
}

export interface RunHandle {
  abort: () => void;
}

export interface SessionInfo {
  id: string;
  title?: string;
  updated?: number;
  created?: number;
  projectId?: string;
  directory?: string;
  engine?: EngineType;
}

export interface StepInfo {
  id: string;
  tool: string;
  title: string;
  state: string;
  input?: unknown;
  output?: unknown;
  durationMs?: number;
}

export interface AgentQuestionOption {
  label: string;
  description?: string;
}

export interface AgentQuestion {
  header?: string;
  question: string;
  options: AgentQuestionOption[];
  multiple?: boolean;
}

export interface FinishInfo {
  tokens?: {
    total?: number;
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: {
      read?: number;
      write?: number;
    };
  };
  cost?: number;
}

export interface UsageWindow {
  input: number;
  output: number;
  cost: number;
}

export interface UsageStats {
  h5: UsageWindow;
  week: UsageWindow;
  month: UsageWindow;
}

export interface PermissionRequestOption {
  optionId: string;
  label: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface PermissionRequest {
  id: string;
  toolName: string;
  title: string;
  kind?: string;
  command?: string;
  filePath?: string;
  rawInput?: unknown;
  options: PermissionRequestOption[];
  respond: (optionId: string | null) => void;
}

export interface StreamCallbacks {
  onSession: (sessionId: string) => void;
  onText: (text: string, partId: string) => void;
  onReasoning: (text: string, partId: string) => void;
  onStep: (step: StepInfo) => void;
  onQuestion?: (questions: AgentQuestion[]) => void;
  onPermissionRequest?: (req: PermissionRequest) => void;
  onContextUsage?: (used: number, limit: number) => void;
  onActivity?: (activity: string) => void;
  onFinish: (info: FinishInfo) => void;
  onError: (message: string) => void;
  onDone: (exitCode: number) => void;
  onRaw?: (line: string) => void;
}

export interface HistoryUser {
  role: "user";
  text: string;
  contextLabel?: string;
  timestamp?: number;
}

export interface HistoryAssistant {
  role: "assistant";
  text: string;
  reasoning?: string;
  tokens?: {
    total?: number;
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
  cost?: number;
  timestamp?: number;
}

export type HistoryMessage = HistoryUser | HistoryAssistant;
export type HistoryMap = Record<string, HistoryMessage[]>;

export interface PromptTemplate {
  name: string;
  text: string;
}

export interface ModelCatalogEntry {
  /** Base model identifier (without Antigravity effort suffix or OpenCode `#variant`). */
  id: string;
  /** Human-readable model name (e.g. "Gemini 4 Neon", "Orchestrator (Neon)"). */
  label: string;
  /** Optional display group or vendor (e.g. "Models", "Orchestrators", "opencode-go"). */
  group?: string;
  /** Supported effort/variant levels in display order; empty means no effort selector. */
  efforts?: string[];
  /** Optional context window size in tokens. */
  contextLimit?: number;
  /** Optional map from effort key -> raw CLI model ID (for effort-suffixed models). */
  effortModelIds?: Record<string, string>;
}

export interface CachedModelCatalog {
  key: string;
  entries: ModelCatalogEntry[];
  fetchedAt: number;
}

export interface PluginSettings {
  language: Language;
  engine: EngineType;
  /** Per-engine configuration map */
  engines: Record<string, EngineConfig>;
  // Shared settings
  anydocEnabled: boolean;
  anydocBinary: string;
  /** Send scanned documents to the hosted Firecrawl Parse OCR service. */
  anydocHostedOcr: boolean;
  autoApprove: boolean;
  showThinking: boolean;
  showToolIO: boolean;
  sessionId: string;
  sessionEngines?: Record<string, EngineType>;
  sessionTitles?: Record<string, string>;
  /** Persisted per-engine model catalogs for instant picker opening. */
  modelCache?: Record<string, CachedModelCatalog>;
  pinned: string[];
  prompts: PromptTemplate[];
  /** Automatically summarize and prepare a new session when context saturates. */
  autoContinueOnLimit: boolean;
  /** Persist chat history in the plugin's data.json. */
  saveHistory: boolean;
  /** Maximum number of history sessions kept on disk. */
  historyMaxSessions: number;
  /** Maximum approximate size of the persisted history, in bytes. */
  historyMaxBytes: number;
  dbAutoCleanup: boolean;
  dbCleanupMaxMB: number;
  dbCleanupAgeDays: number;
  maxAttachMB: number;
}

export {
  DEFAULT_ENGINE_CONFIGS,
  DEFAULT_SETTINGS,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_TEXT,
  SETTING_BOUNDS,
  clampInt,
  createDefaultEnginesMap,
  getEngineConfig,
  migrateSettings,
} from "./settings";
