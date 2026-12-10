import { basename } from "path";
import type { RunnerHost } from "../../core/provider";
import type {
  AgentQuestion,
  AgentQuestionOption,
  EngineType,
  SessionInfo,
  UsageStats,
  UsageWindow,
} from "../../core/types";

/**
 * List sessions saved in Obsidian histories for a given engine.
 */
export function listHistorySessionsHelper(
  plugin: RunnerHost,
  engineId: EngineType,
  seenIds = new Set<string>(),
  legacyIdMatcher?: RegExp
): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  const histories = plugin.histories ?? {};
  const sessionEngines = plugin.settings.sessionEngines ?? {};

  for (const [id, msgs] of Object.entries(histories)) {
    if (seenIds.has(id)) continue;
    const matchesEngine =
      sessionEngines[id] === engineId ||
      (!sessionEngines[id] && Boolean(legacyIdMatcher?.test(id)));
    if (matchesEngine) {
      const firstUser = msgs.find((m) => m.role === "user" && m.text.trim());
      const rawTitle = firstUser?.text
        ? firstUser.text.trim().replace(/\s+/g, " ")
        : id;
      const title =
        rawTitle.length > 44 ? rawTitle.slice(0, 41) + "…" : rawTitle;
      const lastTs = msgs[msgs.length - 1]?.timestamp ?? Date.now();
      sessions.push({
        id,
        title,
        updated: lastTs,
        engine: engineId,
      });
      seenIds.add(id);
    }
  }
  return sessions;
}

/**
 * Read the last turn's token usage from saved Obsidian history.
 */
export function getHistorySessionTokensHelper(
  plugin: RunnerHost,
  sessionId: string
): { input: number; output: number } {
  const history = plugin.getHistory(sessionId);
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role === "assistant" && msg.tokens) {
      const tk = msg.tokens;
      const input =
        Number(tk.input ?? 0) +
        Number(tk.cache?.read ?? 0) +
        Number(tk.cache?.write ?? 0);
      const output = Number(tk.output ?? 0);
      if (input > 0 || output > 0) {
        return { input, output };
      }
    }
  }
  return { input: 0, output: 0 };
}

/**
 * Compute 5h / week / month usage statistics from saved Obsidian histories.
 */
export function computeHistoryUsageStatsHelper(
  plugin: RunnerHost,
  engineId: EngineType,
  legacyIdMatcher?: RegExp
): UsageStats {
  const now = Date.now();
  const h5Cutoff = now - 5 * 3600 * 1000;
  const weekCutoff = now - 7 * 24 * 3600 * 1000;
  const monthCutoff = now - 30 * 24 * 3600 * 1000;

  const h5: UsageWindow = { input: 0, output: 0, cost: 0 };
  const week: UsageWindow = { input: 0, output: 0, cost: 0 };
  const month: UsageWindow = { input: 0, output: 0, cost: 0 };

  const histories = plugin.histories ?? {};
  const sessionEngines = plugin.settings.sessionEngines ?? {};
  for (const [id, msgs] of Object.entries(histories)) {
    const matchesEngine =
      sessionEngines[id] === engineId ||
      (!sessionEngines[id] && Boolean(legacyIdMatcher?.test(id)));
    if (!matchesEngine) continue;

    for (const msg of msgs) {
      if (msg.role === "assistant" && msg.tokens) {
        const inp = msg.tokens.input ?? 0;
        const out = msg.tokens.output ?? 0;
        const cost = msg.cost ?? 0;
        const ts = msg.timestamp;
        const hasTs = typeof ts === "number" && Number.isFinite(ts) && ts > 0;
        if (!hasTs || ts >= monthCutoff) {
          month.input += inp;
          month.output += out;
          month.cost += cost;
        }
        if (hasTs && ts >= weekCutoff) {
          week.input += inp;
          week.output += out;
          week.cost += cost;
        }
        if (hasTs && ts >= h5Cutoff) {
          h5.input += inp;
          h5.output += out;
          h5.cost += cost;
        }
      }
    }
  }
  return { h5, week, month };
}

/**
 * Estimate model context window limit from well-known model family names.
 */
export function estimateModelContextLimitHelper(
  model: string,
  defaultLimit = 128_000
): number {
  const m = (model || "").toLowerCase();
  if (
    m.includes("deepseek-v4") ||
    m.includes("deepseek-flash") ||
    m.includes("deepseek-chat") ||
    m.includes("deepseek-reasoner")
  ) {
    return 1_000_000;
  }
  if (m.includes("gemini")) return 1_048_576; // 1M tokens
  if (
    m.includes("claude-fable") ||
    m.includes("claude-opus-5") ||
    m.includes("claude-sonnet-5") ||
    m.includes("claude-opus-4-8") ||
    m.includes("claude-opus-4.8") ||
    m.includes("claude-opus-4-6") ||
    m.includes("claude-opus-4.6") ||
    m.includes("claude-sonnet-4-6") ||
    m.includes("claude-sonnet-4.6") ||
    m.includes("claude-haiku-5")
  ) {
    return 1_000_000;
  }
  if (m.includes("claude")) return 200_000; // 200K tokens
  if (
    m.includes("gpt-6") ||
    m.includes("gpt-5.6") ||
    m.includes("gpt-5.5") ||
    (m.includes("gpt-5.4") && !m.includes("mini") && !m.includes("nano"))
  ) {
    return 1_050_000;
  }
  if (m.includes("gpt-5")) return 256_000;
  if (m.includes("gpt-4.1")) return 1_047_576;
  if (m.includes("gpt-4")) return 200_000;
  if (
    m.includes("glm-5.3") ||
    (m.includes("glm-5.2") && !m.includes(":free")) ||
    m.includes("kimi-k3") ||
    m.includes("mimo-v2.5") ||
    m.includes("mimo-v2.6") ||
    m.includes("minimax-m3") ||
    m.includes("qwen3.6") ||
    m.includes("qwen3.7") ||
    m.includes("qwen3.8") ||
    m.includes("muse-spark") ||
    m.includes("hy4") ||
    m.includes("beam") ||
    m.includes("longcat") ||
    m.includes("step-5")
  ) {
    return 1_000_000;
  }
  if (
    m.includes("grok-4.7") ||
    m.includes("grok-4.6") ||
    m.includes("grok-4.5")
  ) {
    return 500_000;
  }
  if (m.includes("hermes") || m.includes("deepseek")) return 128_000;
  return defaultLimit;
}

/**
 * Extract a human-friendly target title from arbitrary tool parameters.
 */
export function extractCommonToolTitleHelper(
  plugin: RunnerHost,
  toolName: string,
  input: unknown,
  stateTitle?: string
): string {
  const inp =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : null;
  if (inp) {
    if (typeof inp.toolSummary === "string" && inp.toolSummary.trim()) {
      return inp.toolSummary.trim();
    }
    for (const key of [
      "filePath",
      "file_path",
      "TargetFile",
      "AbsolutePath",
      "Path",
      "path",
    ]) {
      const val = inp[key];
      if (typeof val === "string" && val.trim()) {
        return basename(val.trim()) || val.trim();
      }
    }
    if (typeof inp.DirectoryPath === "string" && inp.DirectoryPath.trim()) {
      const dp = inp.DirectoryPath.trim();
      return basename(dp) || dp;
    }
    if (
      typeof inp.SearchDirectory === "string" &&
      inp.SearchDirectory.trim()
    ) {
      const dirName = basename(inp.SearchDirectory.trim());
      const q = typeof inp.Query === "string" ? inp.Query.trim() : "";
      return q ? `"${q}" in ${dirName}` : dirName;
    }
    if (typeof inp.Query === "string" && inp.Query.trim()) {
      return `"${inp.Query.trim()}"`;
    }
    for (const key of [
      "description",
      "command",
      "CommandLine",
      "cmd",
      "pattern",
      "Pattern",
      "url",
      "query",
      "Role",
      "toolAction",
    ]) {
      const val = inp[key];
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
    if (Array.isArray(inp.todos) && inp.todos.length > 0) {
      const doneCount = inp.todos.filter(
        (t) =>
          t &&
          typeof t === "object" &&
          (t as { status?: string }).status === "completed"
      ).length;
      const tasksWord = plugin.t("tasks");
      const doneWord = plugin.t("done");
      return `${inp.todos.length} ${tasksWord} (${doneCount} ${doneWord})`;
    }
  }
  if (
    stateTitle &&
    stateTitle.trim() &&
    stateTitle.trim().toLowerCase() !== toolName.toLowerCase()
  ) {
    return stateTitle.trim();
  }
  return toolName;
}

/**
 * Parse interactive agent questions from tool parameters across providers.
 */
export function parseCommonQuestionsHelper(input: unknown): AgentQuestion[] {
  if (!input || typeof input !== "object") return [];
  const params = input as Record<string, unknown>;
  let rawQuestions: unknown = params.questions;
  if (typeof rawQuestions === "string") {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(rawQuestions)) return [];

  const result: AgentQuestion[] = [];
  for (const item of rawQuestions) {
    if (!item || typeof item !== "object") continue;
    const qObj = item as Record<string, unknown>;
    const question =
      typeof qObj.question === "string" ? qObj.question.trim() : "";
    if (!question) continue;
    const header =
      typeof qObj.header === "string" ? qObj.header.trim() : undefined;
    const multiple = Boolean(qObj.is_multi_select ?? qObj.multiple);
    const rawOpts = Array.isArray(qObj.options) ? qObj.options : [];
    const options: AgentQuestionOption[] = [];
    for (const opt of rawOpts) {
      if (typeof opt === "string" && opt.trim()) {
        options.push({ label: opt.trim() });
      } else if (opt && typeof opt === "object") {
        const o = opt as Record<string, unknown>;
        const label = typeof o.label === "string" ? o.label.trim() : "";
        if (label) {
          const desc =
            typeof o.description === "string"
              ? o.description.trim()
              : undefined;
          options.push({ label, description: desc });
        }
      }
    }
    result.push({ header, question, options, multiple });
  }
  return result;
}
