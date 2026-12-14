import type { AgentProvider, RunnerHost } from "../core/provider";
import type { ProviderRegistry } from "../core/registry";
import { AntigravityRunner, ANTIGRAVITY_DESCRIPTOR } from "./antigravity/runner";
import { OpencodeRunner, OPENCODE_DESCRIPTOR } from "./opencode/runner";
import { HermesRunner, HERMES_DESCRIPTOR } from "./hermes/runner";
import { PiRunner, PI_DESCRIPTOR } from "./pi/runner";
import { CodexRunner, CODEX_DESCRIPTOR } from "./codex/runner";

export {
  BaseCliRunner,
  MAX_STREAM_LINE_BYTES,
  MAX_INLINE_ATTACHMENT_BYTES,
} from "./base";
export { AntigravityRunner, ANTIGRAVITY_DESCRIPTOR };
export { OpencodeRunner, OPENCODE_DESCRIPTOR };
export { HermesRunner, HERMES_DESCRIPTOR };
export { PiRunner, PI_DESCRIPTOR };
export { CodexRunner, CODEX_DESCRIPTOR };

export type ProviderFactory = (host: RunnerHost) => AgentProvider;

/**
 * Single registration point for all built-in AI CLI providers.
 * Adding a new provider only requires implementing its runner + descriptor
 * and appending its factory here.
 */
export const BUILTIN_PROVIDER_FACTORIES: readonly ProviderFactory[] = [
  (host) => new OpencodeRunner(host),
  (host) => new AntigravityRunner(host),
  (host) => new CodexRunner(host),
  (host) => new HermesRunner(host),
  (host) => new PiRunner(host),
];

export function registerBuiltinProviders(
  registry: ProviderRegistry,
  host: RunnerHost
): void {
  for (const create of BUILTIN_PROVIDER_FACTORIES) {
    registry.register(create(host));
  }
}
