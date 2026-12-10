import type VaultAgentsPlugin from "../../main";
import type { SessionInfo } from "../../core/types";

export const SESSION_CACHE_TTL_MS = 15_000;

interface CachedProviderSessions {
  sessions: SessionInfo[];
  fetchedAt: number;
}

let sessionCacheByPlugin = new WeakMap<
  object,
  Map<string, CachedProviderSessions>
>();
let inflightByPlugin = new WeakMap<
  object,
  Map<string, Promise<SessionInfo[]>>
>();

function getPluginSessionCache(
  plugin: object
): Map<string, CachedProviderSessions> {
  let map = sessionCacheByPlugin.get(plugin);
  if (!map) {
    map = new Map();
    sessionCacheByPlugin.set(plugin, map);
  }
  return map;
}

function getPluginInflight(
  plugin: object
): Map<string, Promise<SessionInfo[]>> {
  let map = inflightByPlugin.get(plugin);
  if (!map) {
    map = new Map();
    inflightByPlugin.set(plugin, map);
  }
  return map;
}

/**
 * Clear cached session lists (per engine or globally) after local mutations.
 */
export function invalidateSessionListCache(
  plugin?: object,
  engineId?: string
): void {
  if (!plugin) {
    sessionCacheByPlugin = new WeakMap();
    inflightByPlugin = new WeakMap();
    return;
  }
  const cache = sessionCacheByPlugin.get(plugin);
  const inflight = inflightByPlugin.get(plugin);
  if (engineId) {
    cache?.delete(engineId);
    inflight?.delete(engineId);
  } else {
    cache?.clear();
    inflight?.clear();
  }
}

function listLocalHistorySessions(
  plugin: VaultAgentsPlugin,
  engineId: string
): SessionInfo[] {
  const sessions: SessionInfo[] = [];
  const histories = plugin.histories ?? {};
  const sessionEngines = plugin.settings.sessionEngines ?? {};
  for (const [id, msgs] of Object.entries(histories)) {
    if (sessionEngines[id] !== engineId) continue;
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
  }
  return sessions;
}

export async function fetchDisplayedSessions(
  plugin: VaultAgentsPlugin,
  viewSession: string,
  fallbackEngine: string,
  options?: { force?: boolean }
): Promise<SessionInfo[]> {
  const force = options?.force ?? false;
  const providers = plugin.registry.getAll();
  const pluginCache = getPluginSessionCache(plugin);
  const pluginInflight = getPluginInflight(plugin);
  const now = Date.now();

  const results = await Promise.allSettled(
    providers.map((p) => {
      // Skip spawning sqlite3/CLI for engines that are not installed locally,
      // while still surfacing any Obsidian-saved chat history for that engine.
      if (p.isAvailable && !p.isAvailable()) {
        return Promise.resolve(listLocalHistorySessions(plugin, p.id));
      }
      if (!force) {
        const cached = pluginCache.get(p.id);
        if (cached && now - cached.fetchedAt < SESSION_CACHE_TTL_MS) {
          return Promise.resolve(cached.sessions);
        }
        const pending = pluginInflight.get(p.id);
        if (pending) return pending;
      }
      const req = p
        .listSessions()
        .then((sessions) => {
          pluginCache.set(p.id, { sessions, fetchedAt: Date.now() });
          return sessions;
        })
        .finally(() => {
          if (pluginInflight.get(p.id) === req) {
            pluginInflight.delete(p.id);
          }
        });
      pluginInflight.set(p.id, req);
      return req;
    })
  );
  const all: SessionInfo[] = [];
  const seen = new Set<string>();

  const titleOverrides = plugin.settings.sessionTitles ?? {};

  results.forEach((res, i) => {
    if (res.status === "fulfilled") {
      const providerId = providers[i].id;
      for (const s of res.value) {
        if (!seen.has(s.id)) {
          seen.add(s.id);
          const engine = s.engine || providerId;
          const title = titleOverrides[s.id] || s.title;
          all.push({ ...s, title, engine });
          if (!plugin.settings.sessionEngines) {
            plugin.settings.sessionEngines = {};
          }
          if (!plugin.settings.sessionEngines[s.id]) {
            plugin.settings.sessionEngines[s.id] = engine;
          }
        }
      }
    }
  });

  all.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
  const pinnedSet = new Set(plugin.settings.pinned ?? []);
  const pinned = all.filter((s) => pinnedSet.has(s.id));
  const recent = all.filter((s) => !pinnedSet.has(s.id)).slice(0, 20);
  const displayed = [...pinned, ...recent];

  // Always include the currently active session so its name is shown
  const hasActive = displayed.some((s) => s.id === viewSession);
  if (viewSession && !hasActive) {
    const found = all.find((s) => s.id === viewSession);
    if (found) {
      displayed.push(found);
    } else {
      const hist = plugin.getHistory(viewSession);
      const firstUser = hist.find(
        (m) => m.role === "user" && m.text.trim()
      );
      const fallbackTitle =
        titleOverrides[viewSession] ||
        (firstUser
          ? firstUser.text.trim().replace(/\s+/g, " ").slice(0, 40)
          : viewSession);
      displayed.push({
        id: viewSession,
        title: fallbackTitle,
        updated: Date.now(),
        engine: fallbackEngine,
      });
    }
  }

  return displayed;
}

export function buildLocalContinuationPrompt(
  plugin: VaultAgentsPlugin,
  sessionId: string,
  assistantLabel: string
): string {
  const history = plugin.getHistory(sessionId);
  const recent = history.slice(-24);
  if (recent.length === 0) {
    return plugin.t(
      "The previous session has no saved history. " +
        "Continue the work from here."
    );
  }
  const lines: string[] = [];
  for (const rec of recent) {
    const who = rec.role === "user" ? plugin.t("User") : assistantLabel;
    const text =
      rec.text.length > 800 ? rec.text.slice(0, 800) + "…" : rec.text;
    lines.push(`${who}: ${text}`);
  }
  return (
    plugin.t("[RECENT HISTORY OF THE PREVIOUS SESSION]") +
    "\n" +
    lines.join("\n\n") +
    "\n\n---\n\n" +
    plugin.t(
      "Continue the work from here, keeping the context above in mind."
    )
  );
}
