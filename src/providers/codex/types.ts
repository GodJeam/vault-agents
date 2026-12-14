export interface CodexExecUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

export interface CodexExecFileChange {
  path?: string;
  kind?: string;
}

export interface CodexExecItem {
  id?: string;
  type?: string;
  text?: string;
  phase?: string;
  command?: string;
  cwd?: string;
  aggregated_output?: string;
  exit_code?: number;
  status?: string;
  changes?: CodexExecFileChange[];
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  query?: string;
  message?: string;
  summary?: string[];
  content?: string[];
}

export interface CodexExecEvent {
  type?: string;
  thread_id?: string;
  item?: CodexExecItem;
  usage?: CodexExecUsage;
  message?: string;
  error?: { message?: string } | string;
}

export interface CodexStreamState {
  accumulatedText: string;
  accumulatedReasoning: string;
  hadToolSinceText: boolean;
  seenItemTexts: Set<string>;
}

export interface CodexModelsCacheEntry {
  slug?: string;
  display_name?: string;
  visibility?: string;
  context_window?: number;
  default_reasoning_level?: string;
  supported_reasoning_levels?: Array<string | { effort?: string }>;
}

export interface CodexModelsCacheFile {
  fetched_at?: string;
  models?: CodexModelsCacheEntry[];
}

export interface CodexAppServerModel {
  id?: string;
  model?: string;
  displayName?: string;
  hidden?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<string | { reasoningEffort?: string }>;
}
